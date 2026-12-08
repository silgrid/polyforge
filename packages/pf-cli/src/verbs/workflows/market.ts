// market.ts — the workflow market as a host reads it: another AIHub's market (anonymous, read-only) listed, one of its
// lanes read and checked, and copied into the routed Cell's AIHub as a new lane installed for every project. A copy
// is the only way in: the copied lane then lives on this AIHub (its versions, its pins, its archive), so a work item
// never depends on the other AIHub staying reachable.
//
// A market answer is untrusted input: the archive must hash to the content hash its own version names, decode
// strictly and keep the authoring layout; the copy is then judged by this host's loader and lint and published
// through the one publish path, whose review (every script with its sha256, every high-risk key, the content hash)
// the person confirms item by item. The source and version ride on the copy as its derivation record
// (market:<origin>/<name>@v<N>#sha256:<hex>). An http origin travels unencrypted: the caller says so.
//
// Which version a host takes: the one its own Bundle's official set names (released with the host, so it runs here),
// else the newest whose contract this host reads; none such is refused with the reason. A copy whose content hash
// the official set names is official: its review is a summary, nothing to confirm item by item. Any other copy keeps
// the full review, whatever the transport.
//
// Reach: the host service's process (the market's reads and the copy) and `pf workflows market` (this AIHub's switch,
// an admin's); a step agent never reaches them — the market routes read are anonymous and public, and the copy and
// the switch go with the operator's key through the station like every registry write (registry.ts).

import {
  AihubClient, checkWorkflowFiles, decodeWorkflowArchive, DEFAULT_MARKET_URL, marketClosed, registryAbsent, WORKFLOW_NAME_RE, workflowArchiveHash,
  type WorkflowArchiveFile,
} from '@polyforge/pf-core/aihub';
import { api, ERROR_CODES, go } from '@polyforge/pf-core/contract';
import { asPfError, errorText, PfError } from '@polyforge/pf-core/errors';
import {
  ContractVersion, emptyOfficialSet, lanePresent, MinContractVersion, OfficialFile, officialLaneOf, officialOf, readOfficialSet, type OfficialMatch,
  type OfficialSet,
} from '@polyforge/pf-core/workflow';
import { ExitStatus, parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { renamed } from './clone.ts';
import { emitJSON, onlyFlags } from './common.ts';
import { workflowsInstall } from './install.ts';
import { workflowsPublish, workflowsPublishPlan, type PublishPlan } from './publish.ts';
import { confirmHere, hostLanes, hubFor, marketDerivation, notFound, onRegistry, refText, registryCli, withHint, withStaged } from './registry.ts';

/** How long one market read may take. */
const marketTimeoutMs = 20_000;

/** marketClient: a keyless client of the market at url (an http or https base URL; anything else throws). */
export function marketClient(url: string): AihubClient {
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`the workflow market ${JSON.stringify(url)} is no http(s) URL`);
  return new AihubClient(u.origin, '', { timeoutMs: marketTimeoutMs });
}

/** encrypted: whether the market at url is reached over TLS. */
export function marketEncrypted(url: string): boolean {
  return new URL(url).protocol === 'https:';
}

/**
 * MarketChoice: the version of one market lane this host takes (version 0: none, `reason` says why and `needs` names
 * the contract the newest version declares), whether it is official here, and a newer version beside it (0: none).
 */
export interface MarketChoice {
  version: number;
  content_hash: string;
  contract: number;
  official: OfficialMatch | null;
  newer: number;
  needs: number;
  reason: string;
}

/** MarketListing: the market's lanes, or why there are none (closed by its admin, no market there, not reachable). */
export interface MarketListing {
  state: 'ok' | 'closed' | 'absent' | 'unreachable';
  workflows: api.MarketWorkflow[];
  /** by lane name: the version this host takes */
  choices: Record<string, MarketChoice>;
  reason: string;
}

/** readable: this host's loader reads a lane of contract c (directly or through its adapters). */
export function readable(c: number): boolean {
  return c >= MinContractVersion && c <= ContractVersion;
}

/** contractRange: this host's contract range as a person reads it. */
export function contractRange(): string {
  return MinContractVersion === ContractVersion ? `${ContractVersion}` : `${MinContractVersion}–${ContractVersion}`;
}

/**
 * marketChoice: the version of a market lane this host takes, over its versions (ascending; the newest alone when
 * that is all the caller read): the one official names for the name, else the newest this host reads.
 */
export function marketChoice(name: string, latest: number, versions: readonly api.WorkflowVersion[], official: OfficialSet): MarketChoice {
  const ours = officialLaneOf(official, name);
  let pick = ours === null ? undefined : versions.find((v) => v.content_hash === ours.hash);
  if (pick === undefined) pick = [...versions].reverse().find((v) => readable(Number(v.contract)));
  if (pick === undefined) {
    const newest = versions.find((v) => v.version === latest) ?? versions[versions.length - 1];
    const needs = Number(newest?.contract ?? 0);
    return {
      version: 0, content_hash: '', contract: 0, official: null, newer: 0, needs,
      reason: `the newest version v${latest} declares workflow contract ${needs}; this host reads contracts ${contractRange()}${needs > ContractVersion ? ': upgrade the host' : ''}`,
    };
  }
  const version = Number(pick.version);
  return {
    version, content_hash: pick.content_hash, contract: Number(pick.contract), official: officialOf(official, pick.content_hash),
    newer: latest > version ? latest : 0, needs: 0, reason: '',
  };
}

/** marketListing: the lanes of the market at url, each with the version this host takes; never rejects (a failure is its state and reason). */
export async function marketListing(url: string, official: OfficialSet = emptyOfficialSet()): Promise<MarketListing> {
  let c: AihubClient;
  let workflows: api.MarketWorkflow[];
  try {
    c = marketClient(url);
    workflows = (await c.marketCatalog()).workflows ?? [];
  } catch (e) {
    const state = marketClosed(e) ? 'closed' : registryAbsent(e) ? 'absent' : 'unreachable';
    return { state, workflows: [], choices: {}, reason: errorText(e) };
  }
  const choices: Record<string, MarketChoice> = {};
  await Promise.all(workflows.map(async (w) => {
    const latest = w.latest === undefined || w.latest === null ? [] : [w.latest];
    // The newest alone settles it unless the official set names this lane or the newest is not readable here.
    const enough = latest.length > 0 && officialLaneOf(official, w.name) === null && readable(Number(latest[0]!.contract));
    let versions = latest;
    if (!enough) {
      try {
        versions = (await c.marketWorkflow(w.name)).versions ?? latest;
      } catch {
        versions = latest;
      }
    }
    choices[w.name] = marketChoice(w.name, Number(w.latest_version), versions, official);
  }));
  return { state: 'ok', workflows, choices, reason: '' };
}

/** hostOfficial: the official set of this host's Bundle; one that cannot be read trusts nothing (said on stderr). */
export async function hostOfficial(cli: CliContext): Promise<OfficialSet> {
  try {
    return readOfficialSet((await hostLanes(cli, 'workflows market')).root);
  } catch (e) {
    cli.stderr.write(`note: this host's official lane set is unreadable (${errorText(e)}); every market lane is reviewed item by item\n`);
    return emptyOfficialSet();
  }
}

/** MarketVersion: one market lane's version, its files checked against its own content hash. */
export interface MarketVersion {
  workflow: api.MarketWorkflow;
  version: api.WorkflowVersion;
  files: WorkflowArchiveFile[];
}

/** readMarketVersion: name's version (null = the newest) from the market at url, its archive checked and decoded. */
export async function readMarketVersion(url: string, name: string, version: number | null): Promise<MarketVersion> {
  if (!WORKFLOW_NAME_RE.test(name)) throw new Error(`${JSON.stringify(name)} is not a workflow name`);
  const c = marketClient(url);
  const workflow = await c.marketWorkflow(name);
  const want = version ?? workflow.latest_version;
  const v = (workflow.versions ?? []).find((x) => x.version === want);
  if (v === undefined) throw new PfError(ERROR_CODES.ErrCoreNotFound, `the market lane ${name} has no version v${want} (its newest is v${workflow.latest_version})`);
  const archive = await c.marketArchive(v.content_hash);
  const got = workflowArchiveHash(archive);
  if (got !== v.content_hash) throw new Error(`the market archive of ${refText(name, want)} hashes to ${got}, not its content hash ${v.content_hash}`);
  let files: WorkflowArchiveFile[];
  try {
    files = decodeWorkflowArchive(archive);
  } catch (e) {
    throw new Error(`the market archive of ${refText(name, want)} is unreadable: ${errorText(e)}`, { cause: e });
  }
  const bad = checkWorkflowFiles(files, 'lane');
  if (bad !== null) throw new Error(`the market archive of ${refText(name, want)} is no lane: ${bad}`);
  return { workflow, version: v, files };
}

/** MarketCopyInput: the market, the lane and its version (null = the newest), and the name it takes here (default its own). */
export interface MarketCopyInput {
  url: string;
  name: string;
  version?: number | null;
  as?: string;
}

/** MarketCopyPlan: the publish review of the copy, and what it copies (the derivation record it carries). */
export interface MarketCopyPlan {
  plan: PublishPlan;
  source: { url: string; name: string; version: number; content_hash: string; derived_from: string };
  /** the copied files by path, as the review shows their texts */
  files: WorkflowArchiveFile[];
  /** the copy's content hash is in this host's official set (null: a third party's, reviewed item by item) */
  official: OfficialMatch | null;
}

/** copyFiles: the market version's files under the name the copy takes (workflow.yaml's name rewritten when it differs). */
function copyFiles(read: MarketVersion, as: string): WorkflowArchiveFile[] {
  return as === read.workflow.name ? read.files : renamed(read.files, as);
}

async function prepareCopy(input: MarketCopyInput): Promise<{ read: MarketVersion; as: string; derived: string }> {
  const as = input.as ?? input.name;
  if (!WORKFLOW_NAME_RE.test(as)) throw new Error(`${JSON.stringify(as)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  const read = await readMarketVersion(input.url, input.name, input.version ?? null);
  const c = Number(read.version.contract);
  if (!readable(c)) {
    throw new PfError(ERROR_CODES.ErrCoreConflict, `${refText(read.workflow.name, read.version.version)} declares workflow contract ${c}; this host reads contracts ${contractRange()}${c > ContractVersion ? ': upgrade the host' : ''}`);
  }
  return { read, as, derived: marketDerivation(input.url, read.workflow.name, read.version.version, read.version.content_hash) };
}

async function officialCopy(cli: CliContext, contentHash: string): Promise<OfficialMatch | null> {
  return officialOf(await hostOfficial(cli), contentHash);
}

/** marketCopyPlan: the review of copying a market lane into the routed Cell's AIHub as a new lane installed for every project. */
export async function marketCopyPlan(cli: CliContext, input: MarketCopyInput): Promise<MarketCopyPlan> {
  const { read, as, derived } = await prepareCopy(input);
  const files = copyFiles(read, as);
  const plan = await withStaged(as, files, (dir) => workflowsPublishPlan(cli, { dir, base: 0, derivedFrom: derived, install: true }));
  return {
    plan, files, official: await officialCopy(cli, plan.content_hash),
    source: { url: input.url, name: read.workflow.name, version: read.version.version, content_hash: read.version.content_hash, derived_from: derived },
  };
}

/**
 * marketCopy: a fresh read and review of the copy, then its publish (installed for every project). expect is the content
 * hash the person reviewed: a market version that changed since answers no copy.
 */
export async function marketCopy(cli: CliContext, input: MarketCopyInput & { expect: string }): Promise<{ copy: MarketCopyPlan; version: api.WorkflowVersion }> {
  const { read, as, derived } = await prepareCopy(input);
  const files = copyFiles(read, as);
  return withStaged(as, files, async (dir) => {
    const plan = await workflowsPublishPlan(cli, { dir, base: 0, derivedFrom: derived, install: true });
    if (plan.content_hash !== input.expect) throw new Error(`the copy of ${refText(read.workflow.name, read.version.version)} is not the content reviewed (${input.expect}): review it again`);
    const done = await workflowsPublish(cli, { dir, base: 0, derivedFrom: derived, install: true });
    const official = await officialCopy(cli, done.plan.content_hash);
    // Recorded as an install's confirmation too, so a host rolled back to a release without an official set does not ask.
    if (official !== null) await confirmHere(cli, { name: as, version: done.version.version, hash: done.version.content_hash }, done.plan.policy_summary?.looser ?? []);
    return {
      copy: { plan: done.plan, files, official, source: { url: input.url, name: read.workflow.name, version: read.version.version, content_hash: read.version.content_hash, derived_from: derived } },
      version: done.version,
    };
  });
}

/** MarketInitRow: one official lane after an initialization — copied, installed, already present, or why not. */
export interface MarketInitRow {
  name: string;
  /** missing: what a dry run would copy or install */
  state: 'copied' | 'installed' | 'missing' | 'present' | 'conflict' | 'unavailable' | 'failed';
  /** the version the routed Cell's AIHub installs now (0: none) */
  version: number;
  reason: string;
}

/**
 * marketInit: a host's first lanes — every official lane its Bundle's set names and does not ship itself, copied from
 * the market at url into the routed Cell's AIHub under its own name at the version the set names, and installed for
 * every project. A lane the AIHub already installs is left as it is; one it carries uninstalled at that version is
 * installed; another lane of that name is reported, never overwritten. Lane by lane: one failure stops no other.
 * dryRun reads the AIHub and the market only: a lane to copy or install is `missing`.
 */
export async function marketInit(cli: CliContext, url: string, opts: { dryRun?: boolean } = {}): Promise<MarketInitRow[]> {
  const { root } = await hostLanes(cli, 'workflows market');
  const official = readOfficialSet(root);
  const lanes = official.lanes.filter((l) => l.kind === 'lane');
  if (lanes.length === 0) throw new Error(`workflows market --init: this host's release names no official lane (${root} carries no ${OfficialFile} or one naming none)`);
  const hub = await hubFor(cli);
  const installs = (await onRegistry(hub, hub.laneInstalls())).installs ?? [];
  const catalog = (await onRegistry(hub, hub.workflowCatalog(false))).workflows ?? [];
  const rows: MarketInitRow[] = [];
  for (const l of lanes) {
    if (lanePresent(root, l.name)) continue; // a Bundle that still ships it (a development checkout)
    const row = (state: MarketInitRow['state'], version: number, reason = ''): void => void rows.push({ name: l.name, state, version, reason });
    try {
      const inst = installs.find((i) => i.name === l.name);
      if (inst !== undefined) {
        row('present', inst.version, officialOf(official, inst.content_hash) === null ? `installed at v${inst.version}, a version no release of this host shipped` : '');
        continue;
      }
      if (catalog.some((w) => w.name === l.name)) {
        const v = ((await onRegistry(hub, hub.getWorkflow(l.name))).versions ?? []).find((x) => x.content_hash === l.hash);
        if (v === undefined) {
          row('conflict', 0, `this AIHub carries another lane named ${l.name}; install or rename it by hand`);
          continue;
        }
        if (opts.dryRun === true) row('missing', 0);
        else row('installed', (await workflowsInstall(cli, { name: l.name, version: v.version })).result.install.version);
        continue;
      }
      const listed = await marketClient(url).marketWorkflow(l.name).catch((e: unknown) => {
        if (notFound(e) && !marketClosed(e)) return null;
        throw e;
      });
      const v = (listed?.versions ?? []).find((x) => x.content_hash === l.hash);
      if (v === undefined) {
        row('unavailable', 0, `the market ${url} has no version of ${l.name} this release shipped (${l.hash})`);
        continue;
      }
      if (opts.dryRun === true) row('missing', 0);
      else row('copied', (await marketCopy(cli, { url, name: l.name, version: v.version, expect: l.hash })).version.version);
    } catch (e) {
      row(marketClosed(e) ? 'unavailable' : 'failed', 0, errorText(e));
    }
  }
  return rows;
}

const MarketInitT = go.struct<{ lanes: MarketInitRow[] }>('cli.marketInit', () => [go.field('lanes', go.slice(go.struct<MarketInitRow>('cli.marketInitRow', () => [
  go.field('name', go.string), go.field('state', go.string), go.field('version', go.int), go.field('reason', go.string, 'omitempty'),
])))]);

/** marketInitText: the rows as a person reads them. */
function marketInitText(rows: readonly MarketInitRow[]): string {
  if (rows.length === 0) return 'every official lane is shipped with this host: nothing to install\n';
  return rows.map((r) => `${r.name.padEnd(12)} ${r.state}${r.version > 0 ? ` v${r.version}` : ''}${r.reason !== '' ? ` — ${r.reason}` : ''}\n`).join('');
}

/** workflowsMarket: this AIHub's market switch (an admin opens or closes it; open undefined reads it). */
export async function workflowsMarket(cli: CliContext, open?: boolean): Promise<api.MarketState> {
  const hub = await hubFor(cli);
  try {
    return await onRegistry(hub, open === undefined ? hub.marketState() : hub.setMarket(open));
  } catch (e) {
    if (asPfError(e)?.code === 'AUTH-403') throw withHint(e, 'an admin of this AIHub opens or closes its market');
    throw e;
  }
}

/** runWorkflowsMarket: `pf workflows market [--open|--close]` (args: what follows `market`). */
export async function runWorkflowsMarket(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows market', 'open', 'close', 'init', 'url');
  if (pos.length !== 0) throw new Error(`workflows market: unexpected arguments ${pos.join(' ')} (it takes --open or --close, --init [--url <market>], or nothing to read the state)`);
  const on = fs.lookup('open')!.value.string() === 'true';
  const off = fs.lookup('close')!.value.string() === 'true';
  const init = fs.lookup('init')!.value.string() === 'true';
  const url = fs.lookup('url')!.value.string();
  if (on && off) throw new Error('workflows market: --open and --close exclude each other');
  if (init && (on || off)) throw new Error('workflows market: --init excludes --open and --close');
  if (url !== '' && !init) throw new Error('workflows market: --url names the market --init copies from');
  registryCli(cli);
  if (init) {
    const rows = await marketInit(cli, url === '' ? DEFAULT_MARKET_URL : url);
    if (cli.json) emitJSON(cli, MarketInitT, { lanes: rows });
    else cli.stdout.write(marketInitText(rows));
    if (rows.some((r) => r.state === 'conflict' || r.state === 'unavailable' || r.state === 'failed')) throw new ExitStatus(1);
    return;
  }
  const st = await workflowsMarket(cli, on ? true : off ? false : undefined);
  if (cli.json) emitJSON(cli, api.MarketState, st);
  else cli.stdout.write(st.open ? 'the workflow market is open: anyone who reaches this AIHub reads its active lanes without a key\n' : 'the workflow market is closed\n');
}
