// clone.ts — `pf workflows clone <name>[@vN] --as <new> --out <dir> [--yes]` (polyforge#286 dev.31 REG-CLI; design
// inv/dev31/workflow-design.md §5.2 克隆, owner's correction: a clone derives a NEW workflow that belongs to the
// cloner). Its base is a built-in lane of this host (`<name>` naming one: the station's Bundle) or a public version
// (`<name>@vN`, else the newest; a deleted workflow's versions included, so a dropped workflow can be taken over).
// The clone is written as the lane directory <out>/<new>/ with workflow.yaml's name changed to <new>; nothing is
// written to AIHub — the new name is created by the first `pf workflows publish`, which carries the derivation record
// (builtin:<name>@<release>#sha256:<hex>, or <name>@v<N>) clone prints in the next command, and its own scope (the
// cloner's choice: --project <p> or --global). A project workflow is cloned only by who can see it.
//
// The clone is judged by the one lane loader the way a claiming host reads a public lane (a user lane over this
// host's built-in shared tree) and its access summary recomputed here, never trusted from AIHub: a clone looser than
// the default access is written only when confirmed (--yes). A lane this host cannot load is refused — its access
// cannot be judged here.
//
// Reach: the operator's pf and the host service (workflowsCloneSource, workflowsClone); a step agent is refused
// (registry.ts).

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { LooserKey } from '@polyforge/harness/access';
import { WORKFLOW_NAME_RE, workflowArchiveHash, encodeWorkflowArchive, type WorkflowArchiveFile } from '@polyforge/pf-core/aihub';
import { api, go, type GoType } from '@polyforge/pf-core/contract';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { emitJSON, goAbs, onlyFlags, S, stringFlag } from './common.ts';
import {
  builtinName, confirmHere, contractText, filesOfDir, hostLanes, hubFor, judgeLane, looserRefusal, looserText, notFound, onRegistry, parseRef, readPublicVersion,
  refText, registryCli, textOf, writeFiles, type VersionRef,
} from './registry.ts';
import { builtinSchedule, scheduleClone, ScheduleCloneResultT } from './schedules.ts';

/** Where a clone comes from: its files, the derivation record a publish carries, and its base. */
export interface CloneSource {
  /** builtin (this host's Bundle) or public (an AIHub version) */
  source: 'builtin' | 'public';
  name: string;
  /** the public version (0 for a built-in lane) */
  version: number;
  /** the lane's content hash */
  content_hash: string;
  derived_from: string;
  files: WorkflowArchiveFile[];
}

/**
 * workflowsCloneSource: the base of a clone — a built-in lane of this host when ref names one with no version, else
 * the public version (the newest when none is named; a tombstone's too). Nothing is written.
 */
export async function workflowsCloneSource(cli: CliContext, ref: VersionRef): Promise<CloneSource> {
  const { root, release } = await hostLanes(cli, 'workflows clone');
  if (ref.version === null && builtinName(root, ref.name)) {
    const files = filesOfDir(join(root, ref.name));
    const hash = workflowArchiveHash(encodeWorkflowArchive(files));
    return { source: 'builtin', name: ref.name, version: 0, content_hash: hash, derived_from: `builtin:${ref.name}@${release || 'dev'}#${hash}`, files };
  }
  const pv = await readPublicVersion(await hubFor(cli), ref);
  return {
    source: 'public', name: ref.name, version: pv.version.version, content_hash: pv.version.content_hash,
    derived_from: refText(ref.name, pv.version.version), files: pv.files,
  };
}

/** renamed: the files with workflow.yaml's top-level name set to name (the loader binds it to the directory). */
export function renamed(files: readonly WorkflowArchiveFile[], name: string): WorkflowArchiveFile[] {
  return files.map((f) => (f.path === 'workflow.yaml' ? { path: f.path, bytes: Buffer.from(textOf(f.bytes).replace(/^name:[ \t]*\S.*$/m, `name: ${name}`), 'utf8') } : f));
}

/** WorkflowsCloneInput: the base (a name, or name@vN), the new name, the directory the lane lands under, the confirmation. */
export interface WorkflowsCloneInput {
  source: VersionRef;
  as: string;
  /** the clone is written as <out>/<as>/ (absolute, or against the invocation's working directory) */
  out: string;
  /** the operator confirmed the looser-than-default access the clone carries */
  confirmRelaxations?: boolean;
}

/** CloneResult: where the clone landed, what it came from, its looser keys and the publish that creates the name. */
export interface CloneResult {
  name: string;
  dir: string;
  source: string;
  derived_from: string;
  files: number;
  looser: LooserKey[];
  /** the next command: the publish carrying the derivation record (its scope, --project <p> or --global, is the cloner's choice) */
  publish: string;
}

/** shellWord: s quoted for a POSIX shell when it needs it. */
function shellWord(s: string): string {
  return /^[A-Za-z0-9_./:@#=+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * workflowsClone: the clone written as <out>/<as>/. Refused before anything lands: a bad or taken name (a built-in
 * lane of this host, a published workflow — a deleted one's too), an existing target, a lane this host cannot load,
 * and a looser-than-default access not confirmed. The lane is staged under <out>/_pf-clone-<random>/ (no lane set
 * lists a `_` directory) and renamed into place; a crash leaves only that staging directory.
 */
export async function workflowsClone(cli: CliContext, input: WorkflowsCloneInput): Promise<CloneResult> {
  const as = input.as;
  if (!WORKFLOW_NAME_RE.test(as)) throw new Error(`workflows clone: --as ${JSON.stringify(as)} is not a workflow name (^[a-z][a-z0-9-]{0,39}$)`);
  const { root } = await hostLanes(cli, 'workflows clone');
  if (builtinName(root, as)) throw new Error(`workflows clone: ${as} is the name of a built-in lane this host ships — choose another name`);
  const hub = await hubFor(cli);
  let taken: api.Workflow | null = null;
  try {
    taken = await onRegistry(hub, hub.getWorkflow(as));
  } catch (e) {
    if (!notFound(e)) throw e;
  }
  if (taken !== null) throw new Error(`workflows clone: ${as} is already a public workflow (${taken.status}, newest v${taken.latest_version}) — a name is never reused; choose another`);
  const out = goAbs(cli.cwd, input.out);
  const target = join(out, as);
  if (existsSync(target)) throw new Error(`workflows clone: ${target} already exists`);
  const src = await workflowsCloneSource(cli, input.source);
  const files = renamed(src.files, as);
  mkdirSync(out, { recursive: true });
  const stage = join(out, `_pf-clone-${randomBytes(6).toString('hex')}`);
  try {
    const dir = join(stage, as);
    mkdirSync(dir, { recursive: true });
    writeFiles(dir, files);
    const judged = judgeLane(dir, root);
    const what = src.source === 'builtin' ? `the built-in lane ${src.name}` : refText(src.name, src.version);
    if (judged.summary === null) throw new Error(`workflows clone: this host's lane loader cannot read ${what} as ${as} (${contractText(judged.errors)}), so its access cannot be judged here — clone it on a host whose release reads it`);
    const looser = [...judged.summary.looser];
    const wait = looserRefusal(what, looser, input.confirmRelaxations === true);
    if (wait !== null) throw new Error(`workflows clone: ${wait}`);
    renameSync(dir, target);
    // A public version's looser keys, confirmed: this host keeps that confirmation (a built-in lane is no pinned version).
    if (src.source === 'public') await confirmHere(cli, { name: src.name, version: src.version, hash: src.content_hash }, looser);
    const publish = `pf workflows publish ${shellWord(target)} --derived-from ${shellWord(src.derived_from)}`;
    return { name: as, dir: target, source: what, derived_from: src.derived_from, files: files.length, looser, publish };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** cloneIsSchedule: the clone's base is a schedule — a built-in one of this host, or a published one. */
async function cloneIsSchedule(cli: CliContext, ref: VersionRef): Promise<boolean> {
  const { root } = await hostLanes(cli, 'workflows clone');
  if (ref.version === null && builtinName(root, ref.name)) return false;
  if (ref.version === null && builtinSchedule(root, ref.name)) return true;
  const hub = await hubFor(cli);
  try {
    return (await onRegistry(hub, hub.getWorkflow(ref.name))).kind === 'schedule';
  } catch (e) {
    if (notFound(e)) return false;
    throw e;
  }
}

// ---- the CLI face ---------------------------------------------------------------------

const CloneResultT: GoType<CloneResult> = go.struct<CloneResult>('cli.cloneResult', () => [
  go.field('name', S), go.field('dir', S), go.field('source', S), go.field('derived_from', S), go.field('files', go.int),
  go.field('looser', go.slice(go.struct<LooserKey>('access.LooserKey', () => [go.field('step', S), go.field('key', S), go.field('value', S)]))),
  go.field('publish', S),
]);

/** runWorkflowsClone: `pf workflows clone` (args: what follows `clone`). */
export async function runWorkflowsClone(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const pos = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows clone', 'as', 'out', 'yes');
  if (pos.length !== 1) throw new Error(`workflows clone: name one workflow (<name> or <name>@v<N>), got ${pos.length} argument(s)`);
  const as = stringFlag(fs, 'as');
  const out = stringFlag(fs, 'out');
  if (as === '' || out === '') throw new Error('workflows clone: --as <new-name> and --out <dir> are required (the clone lands at <dir>/<new-name>/)');
  const source = parseRef(pos[0]!, 'workflows clone');
  registryCli(cli);
  if (await cloneIsSchedule(cli, source)) {
    const r = await scheduleClone(cli, { source, as, out });
    if (cli.json) emitJSON(cli, ScheduleCloneResultT, r);
    else cli.stdout.write(`cloned ${r.source} as the schedule ${r.name} into ${r.dir} (${r.files} file(s)); nothing is published yet\nnext, after editing: ${r.publish} with its scope, --project <p> or --global\n`);
    return;
  }
  const r = await workflowsClone(cli, { source, as, out, confirmRelaxations: fs.lookup('yes')!.value.string() === 'true' });
  if (cli.json) {
    emitJSON(cli, CloneResultT, r);
    return;
  }
  let b = `cloned ${r.source} as ${r.name} into ${r.dir} (${r.files} file(s)); nothing is published yet\n`;
  if (r.looser.length > 0) b += `confirmed looser access: ${looserText(r.looser)}\n`;
  b += `next, after editing: ${r.publish} with its scope, --project <p> or --global\n`;
  cli.stdout.write(b);
}
