// materialize.ts — Go: internal/polyforge/runtime/materialize.go (polyforge#286 dev.29 D1f): the F7 lane — the
// bundle copy into a freshly cloned capsule:
//
//   - the full bundle tree lands under workflows/<bundle>/ — the lane the work item's pin names (dev.31 REG-HOST: a
//     built-in lane of this host's Bundle, a public workflow version by content hash, a workspace's user lane), or
//     the one its lane set resolves when it has no pin; the built-in shared tree (workflows/_shared/) lands beside
//     it, less its scripts' own unit tests (sharedTestsDir); a re-claim whose snapshot differs from the capsule's
//     records the change in artifacts/handoff.md (host.laneChanged);
//   - every step's definition, rendered by the one definition render the driver reads it through, lands under
//     workflows/_rendered/<step>.md;
//   - the completion marker sync/materialized.json records the pinned bundle identity, the workflow contract
//     version, the source, the content hash and the full targets list, written LAST; recovery relaunches only over
//     a snapshot the marker vouches for (materializationComplete).
//
// sync/ is daemon-private state: the capsule .gitignore carries /sync/.
//
// The lane loader and the definition render are pf-core's (synchronous, as B1 ported them); every other read and
// write here is async.

import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { DirWorkflows } from '@polyforge/pf-core/capsule';
import { ERROR_CODES, decode, go, marshalIndent, type GoType } from '@polyforge/pf-core/contract';
import { PfError, WrappedError, errorText } from '@polyforge/pf-core/errors';
import {
  CodeUnknownKey, ContractVersion, SharedDir, SourcePublic, asLoadError, contentHash, foreignSnapshot, laneDirHash,
  lanePresent, load, loadLane, renderDefinition, type ForeignSnapshot, type Step,
} from '@polyforge/pf-core/workflow';
import type { api } from '@polyforge/pf-core/contract';
import { nowStamp, type JobCore, type RuntimeCore, type laneStage } from '../state/index.ts';
import { logf, removeAll, SkipDir, walk } from './goutil.ts';
import { compareGo, mkdirAllAsync, readFileAsync } from '@polyforge/pf-core/gostd';
import type { SceneHost } from './host.ts';
import { dirExists } from './scene.ts';
import { PinUnreadable } from './publiclanes.ts';

/** RelMaterializeMarker is the completion marker: sync/materialized.json. */
export const RelMaterializeMarker = 'sync/materialized.json';
/** gitignoreSyncLine is appended to the capsule .gitignore: sync/ never enters the chain. */
export const gitignoreSyncLine = '/sync/\n';
/** renderedDir holds each step's rendered definition (workflows/_rendered/<step>.md). */
const renderedDir = '_rendered';
/** sharedTestsDir: the one subtree of the built-in shared tree a lane snapshot leaves out. */
const sharedTestsDir = 'scripts/tests';

/** The completion marker's content (materialize.go:66). */
interface materializeMarkerRecord {
  bundle_name: string;
  /** the workflow contract version the snapshot targets */
  contract: number | bigint;
  /** workflow.SourceBuiltin, SourceWorkspace or SourcePublic */
  source: string;
  content_hash: string;
  /** every materialized file's capsule-relative slash path, sorted */
  targets: string[] | null;
  completed_at: string;
}
const materializeMarkerRecord: GoType<materializeMarkerRecord> = go.struct('runtime.materializeMarkerRecord', () => [
  go.field('bundle_name', go.string),
  go.field('contract', go.int),
  go.field('source', go.string),
  go.field('content_hash', go.string),
  go.field('targets', go.slice(go.string)),
  go.field('completed_at', go.string),
]);

/**
 * Runtime.materializationComplete is the recovery trust gate: the marker parses, names j's bundle, records a
 * target set, and every target is a regular file. Anything else answers false.
 */
export async function materializationComplete(r: RuntimeCore, j: JobCore): Promise<boolean> {
  if (j.bundleName === '') return false;
  let m: materializeMarkerRecord;
  try {
    const raw = await fsp.readFile(path.join(j.capsuleDir, RelMaterializeMarker), 'utf8');
    m = decode(materializeMarkerRecord, raw);
  } catch {
    return false;
  }
  const targets = m.targets ?? [];
  if ((m.bundle_name ?? '') !== j.bundleName || targets.length === 0) return false;
  for (const rel of targets) {
    try {
      if (!(await fsp.stat(path.join(j.capsuleDir, rel))).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Runtime.materializeBundle copies the pinned bundle (and the shared tree beside it) into the capsule and writes
 * the completion marker last. The bytes are the lane the pre-claim check judged (j.lane); a journal replay, which
 * has none, copies the lane the lane set resolves now. A re-claim whose chain carries a snapshot this pf cannot run
 * as it stands — another contract version, or keys this pf does not know — keeps it (keptContractSnapshot).
 */
export async function materializeBundle(r: RuntimeCore, host: SceneHost, j: JobCore): Promise<void> {
  if ((r.cfg.workflowsDir ?? '') === '' || j.bundleName === '') return;
  if (j.bundleName === SharedDir) {
    throw new Error(`runtime: ${j.wi}: "${SharedDir}" holds the shared step definitions and is not a workflow bundle`);
  }
  let stage = j.lane;
  if (stage === null || stage.bundle !== j.bundleName) {
    // a journal replay: the claim answer's pin
    const pin = j.item?.lane_pin ?? null;
    try {
      if (pin === null) await host.refreshInstalls(j.project);
      stage = await stageLane(host, j.project, j.bundleName, pin);
    } catch (err) {
      throw new WrappedError(`runtime: ${j.wi}: `, err);
    }
  }
  const workflowsDir = path.join(j.capsuleDir, DirWorkflows);
  const laneDir = path.join(workflowsDir, j.bundleName);
  const kept = keptContractSnapshot(laneDir);
  if (kept !== null) {
    const why = kept.code === CodeUnknownKey
      ? `uses keys this pf does not know (${kept.keys.join(', ')})`
      : `targets workflow contract ${kept.contract}, not ${ContractVersion}`;
    logf(`runtime: ${j.wi}: the capsule's lane snapshot ${why}: kept, so the work item parks blocked (kind contract)`);
    await writeMaterializeMarker(j, Number(kept.contract), stage.source);
    return;
  }
  const before = snapshotHash(laneDir);
  for (const tree of [j.bundleName, SharedDir, renderedDir]) await removeAll(path.join(workflowsDir, tree));
  await writeTo(stage, workflowsDir);
  const after = snapshotHash(laneDir);
  if (before !== '' && after !== '' && before !== after) await host.laneChanged(j, stage.source, before, after, "the capsule's snapshot");
  else if (before === '' && stage.boundHash && after !== '' && stage.boundHash !== after) {
    // a first claim of a workspace pin whose lane was edited since the bind (owner ruling ①): runs as it stands, recorded
    await host.laneChanged(j, stage.source, stage.boundHash, after, 'the content the work item was bound to');
  }
  const { lane, errors } = loadLane(laneDir, stage.source, path.join(workflowsDir, SharedDir));
  const lerr = asLoadError(laneDir, errors);
  if (lerr !== null) throw new WrappedError(`runtime: ${j.wi}: the lane snapshot does not load: `, lerr);
  try {
    await writeRenderedDefinitions(laneDir, path.join(workflowsDir, renderedDir), lane!.steps);
  } catch (err) {
    throw new WrappedError(`runtime: ${j.wi}: `, err);
  }
  await writeMaterializeMarker(j, Number(lane!.contract), stage.source);
}

/**
 * writeRenderedDefinitions writes each step's definition, rendered as the driver reads it (the step's vars and its
 * params' lane defaults), read-only to dir/<step>.md; a dispatch rewrites it at its final param values.
 */
async function writeRenderedDefinitions(laneDir: string, dir: string, steps: readonly Step[]): Promise<void> {
  await mkdirAllAsync(dir, 0o755);
  for (const s of steps) {
    let raw: Uint8Array;
    try {
      raw = renderDefinition(laneDir, s.id, s.vars, s.params);
    } catch (err) {
      throw new WrappedError(`rendering step ${s.id}: `, err);
    }
    await writeAsync(path.join(dir, s.id + '.md'), raw, 0o444);
  }
}

/**
 * keptContractSnapshot answers why the capsule's existing lane snapshot is one this station cannot run as it stands
 * (foreignSnapshot: another workflow contract version, WFC-100 or WFC-101, or only keys this pf does not know,
 * WFC-111), null when it can run or there is none. Such a snapshot is never replaced.
 */
export function keptContractSnapshot(laneDir: string): ForeignSnapshot | null {
  if (!lanePresent(path.dirname(laneDir), path.basename(laneDir))) return null;
  return foreignSnapshot(load(laneDir));
}

/**
 * Runtime.writeMaterializeMarker writes the completion marker over the files the capsule's workflows dir holds for
 * the lane, the shared tree and the rendered definitions, naming the lane's source.
 */
async function writeMaterializeMarker(j: JobCore, contract: number, source: string): Promise<void> {
  const targets: string[] = [];
  for (const tree of [j.bundleName, SharedDir, renderedDir]) {
    const live = path.join(j.capsuleDir, DirWorkflows, tree);
    if (!(await dirExists(live))) continue;
    targets.push(...(await regularFiles(j.capsuleDir, live)));
  }
  targets.sort(compareGo);
  const hash = contentHash(j.capsuleDir, targets);
  const blob = marshalIndent(materializeMarkerRecord, {
    bundle_name: j.bundleName,
    contract,
    source,
    content_hash: hash,
    targets: targets.length === 0 ? null : targets,
    completed_at: nowStamp(),
  }, '', '  ');
  await writeAsync(path.join(j.capsuleDir, RelMaterializeMarker), Buffer.from(blob), 0o444);
}

/** snapshotHash: the content hash of the lane snapshot at laneDir ("" when there is none or it is unreadable). */
function snapshotHash(laneDir: string): string {
  if (!lanePresent(path.dirname(laneDir), path.basename(laneDir))) return '';
  try {
    return laneDirHash(laneDir);
  } catch {
    return '';
  }
}

/** regularFiles answers every regular file under dir as a slash path relative to base. */
async function regularFiles(base: string, dir: string): Promise<string[]> {
  const out: string[] = [];
  await walk(dir, async (p, info, err) => {
    if (err !== null) throw err;
    if (!info!.isFile()) return;
    out.push(path.relative(base, p));
  });
  return out;
}

/**
 * stageLane reads the work item's lane — its pin's, else the one project's lane set resolves (host.resolveLane) —
 * and the set's built-in shared tree, less the shared tree's sharedTestsDir; a lane this host cannot carry is the
 * WFC-123 refusal (host.bundleNotInstalled, the text Go's LaneMissingDetail answers over the same set).
 */
export async function stageLane(host: SceneHost, project: string, bundle: string, pin: api.LanePin | null = null): Promise<laneStage> {
  const res = await host.resolveLane(project, bundle, pin);
  if (res === null) throw host.bundleNotInstalled(project, bundle, pin) ?? new Error(`lane ${bundle} is not in the lane set`);
  const set = host.laneSet(project);
  const st: laneStage = { bundle, source: res.source, files: new Map(), pin: res.pin, backfill: res.backfill, ...(res.boundHash ? { boundHash: res.boundHash } : {}) };
  for (const [tree, base] of [[bundle, res.dir], [SharedDir, path.join(set.builtin, SharedDir)]] as const) {
    if (!(await dirExists(base))) continue;
    await walk(base, async (p, info, werr) => {
      if (werr !== null) throw werr;
      const rel = path.relative(base, p);
      if (info!.isDirectory() && tree === SharedDir && rel === sharedTestsDir) return SkipDir;
      if (!info!.isFile()) return;
      st.files.set(tree + '/' + rel, await readFileAsync(p));
    });
  }
  return st;
}

/** laneStage.writeTo lays the staged files out under a workflows dir, read-only (never edited in place). */
export async function writeTo(st: laneStage, workflowsDir: string): Promise<void> {
  for (const [rel, raw] of st.files) {
    const p = path.join(workflowsDir, rel);
    await mkdirAllAsync(path.dirname(p), 0o755);
    await writeAsync(p, raw, 0o444);
  }
}

/**
 * Runtime.stageCheckedLane is Start's pre-claim lane check: checkBundle, then the lane of the pin (none: the lane
 * set's, installs read fresh) read into memory and judged by the one loader in a scratch directory, and a public
 * version's unconfirmed looser access keys noted (laneStage.unconfirmed). null when bundle is "" or no workflows dir is configured; a refusal
 * rejects DAEMON-414 (nothing is claimed).
 */
export async function stageCheckedLane(
  r: RuntimeCore,
  host: SceneHost,
  wi: string,
  project: string,
  bundle: string,
  pin: api.LanePin | null = null,
): Promise<laneStage | null> {
  // a work item with no pin resolves by name over the project's installs as they stand now
  if (pin === null && bundle !== '' && bundle !== SharedDir) await host.refreshInstalls(project);
  await host.checkBundle(wi, project, bundle, pin);
  if (bundle === '' || (r.cfg.workflowsDir ?? '') === '') return null;
  const refuse = (err: unknown): PfError => new PfError(ERROR_CODES.ErrDaemonWorkspaceYaml,
    `the workflow bundle of ${wi} refused the claim before it was made (the work item stays queued): ${errorText(err)}`, undefined, { cause: err });
  let st: laneStage;
  try {
    st = await stageLane(host, project, bundle, pin);
  } catch (err) {
    // a pinned version this Cell's credential cannot read: claimed, then ended blocked with the reason
    if (err instanceof PinUnreadable) return { bundle, source: SourcePublic, files: new Map(), pin, unreadable: err.message };
    throw refuse(err);
  }
  let scratch: string;
  try {
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-lane-'));
  } catch (err) {
    throw refuse(err);
  }
  try {
    try {
      await writeTo(st, scratch);
    } catch (err) {
      throw refuse(err);
    }
    if (!lanePresent(scratch, bundle)) throw refuse(host.bundleNotInstalled(project, bundle, pin));
    const { lane, errors } = loadLane(path.join(scratch, bundle), st.source, path.join(scratch, SharedDir));
    const lerr = asLoadError(path.join(scratch, bundle), errors);
    if (lerr !== null) throw refuse(new WrappedError(`workflow bundle ${bundle} refused: `, lerr));
    // OD-AM15: a public version's looser access keys this host has not confirmed (the claim ends blocked on them)
    if (st.source === SourcePublic && st.pin?.hash) st.unconfirmed = await host.unconfirmed(lane!, st.pin.hash);
    return st;
  } finally {
    await removeAll(scratch).catch(() => {});
  }
}
