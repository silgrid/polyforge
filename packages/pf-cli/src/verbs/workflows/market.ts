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
// Reach: the host service's process (the market's reads and the copy) and `pf workflows market` (this AIHub's switch,
// an admin's); a step agent never reaches them — the market routes read are anonymous and public, and the copy and
// the switch go with the operator's key through the station like every registry write (registry.ts).

import {
  AihubClient, checkWorkflowFiles, decodeWorkflowArchive, marketClosed, registryAbsent, WORKFLOW_NAME_RE, workflowArchiveHash,
  type WorkflowArchiveFile,
} from '@polyforge/pf-core/aihub';
import { api, ERROR_CODES } from '@polyforge/pf-core/contract';
import { asPfError, errorText, PfError } from '@polyforge/pf-core/errors';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { renamed } from './clone.ts';
import { emitJSON, onlyFlags } from './common.ts';
import { workflowsPublish, workflowsPublishPlan, type PublishPlan } from './publish.ts';
import { hubFor, marketDerivation, onRegistry, refText, registryCli, withHint, withStaged } from './registry.ts';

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

/** MarketListing: the market's lanes, or why there are none (closed by its admin, no market there, not reachable). */
export interface MarketListing {
  state: 'ok' | 'closed' | 'absent' | 'unreachable';
  workflows: api.MarketWorkflow[];
  reason: string;
}

/** marketListing: the lanes of the market at url; never rejects (a failure is its state and reason). */
export async function marketListing(url: string): Promise<MarketListing> {
  try {
    return { state: 'ok', workflows: (await marketClient(url).marketCatalog()).workflows ?? [], reason: '' };
  } catch (e) {
    if (marketClosed(e)) return { state: 'closed', workflows: [], reason: errorText(e) };
    if (registryAbsent(e)) return { state: 'absent', workflows: [], reason: errorText(e) };
    return { state: 'unreachable', workflows: [], reason: errorText(e) };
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
}

/** copyFiles: the market version's files under the name the copy takes (workflow.yaml's name rewritten when it differs). */
function copyFiles(read: MarketVersion, as: string): WorkflowArchiveFile[] {
  return as === read.workflow.name ? read.files : renamed(read.files, as);
}

async function prepareCopy(input: MarketCopyInput): Promise<{ read: MarketVersion; as: string; derived: string }> {
  const as = input.as ?? input.name;
  if (!WORKFLOW_NAME_RE.test(as)) throw new Error(`${JSON.stringify(as)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  const read = await readMarketVersion(input.url, input.name, input.version ?? null);
  return { read, as, derived: marketDerivation(input.url, read.workflow.name, read.version.version, read.version.content_hash) };
}

/** marketCopyPlan: the review of copying a market lane into the routed Cell's AIHub as a new lane installed for every project. */
export async function marketCopyPlan(cli: CliContext, input: MarketCopyInput): Promise<MarketCopyPlan> {
  const { read, as, derived } = await prepareCopy(input);
  const files = copyFiles(read, as);
  const plan = await withStaged(as, files, (dir) => workflowsPublishPlan(cli, { dir, base: 0, derivedFrom: derived, install: true }));
  return { plan, files, source: { url: input.url, name: read.workflow.name, version: read.version.version, content_hash: read.version.content_hash, derived_from: derived } };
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
    return {
      copy: { plan: done.plan, files, source: { url: input.url, name: read.workflow.name, version: read.version.version, content_hash: read.version.content_hash, derived_from: derived } },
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
