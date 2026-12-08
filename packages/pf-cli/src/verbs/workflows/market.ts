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
  AihubClient, checkWorkflowFiles, decodeWorkflowArchive, marketClosed, registryAbsent, WORKFLOW_NAME_RE, workflowArchiveHash,
  type WorkflowArchiveFile,
} from '@polyforge/pf-core/aihub';
import { api, ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError, errorText, PfError } from '@polyforge/pf-core/errors';
import {
  ContractVersion, emptyOfficialSet, MinContractVersion, officialLaneOf, officialOf, readOfficialSet, type OfficialMatch, type OfficialSet,
} from '@polyforge/pf-core/workflow';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { renamed } from './clone.ts';
import { emitJSON, onlyFlags } from './common.ts';
import { workflowsPublish, workflowsPublishPlan, type PublishPlan } from './publish.ts';
import { confirmHere, hostLanes, hubFor, marketDerivation, onRegistry, refText, registryCli, withHint, withStaged } from './registry.ts';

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
  onlyFlags(fs, 'workflows market', 'open', 'close');
  if (pos.length !== 0) throw new Error(`workflows market: unexpected arguments ${pos.join(' ')} (it takes --open or --close, or nothing to read the state)`);
  const on = fs.lookup('open')!.value.string() === 'true';
  const off = fs.lookup('close')!.value.string() === 'true';
  if (on && off) throw new Error('workflows market: --open and --close exclude each other');
  registryCli(cli);
  const st = await workflowsMarket(cli, on ? true : off ? false : undefined);
  if (cli.json) emitJSON(cli, api.MarketState, st);
  else cli.stdout.write(st.open ? 'the workflow market is open: anyone who reaches this AIHub reads its active lanes without a key\n' : 'the workflow market is closed\n');
}
