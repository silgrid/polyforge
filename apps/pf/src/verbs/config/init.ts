// init.ts — `pf init [<workspace-dir>]`, the local half of workspace init
// (polyforge#286 dev.29 C4; Go: internal/polyforge/cli/verbs_init.go). It
// gives an existing workspace its runtime-artifact layout (scratch/, www/, the
// layout section of the notes file's polyforge-managed block) and, for a
// workspace a Cell maps, that Cell's own file's default
// [memory_policy."<path>".default] block (idempotent; written in the writer
// section, F16). Without --profile, PF_PROFILE, --host or --config the
// block goes to every Cell file whose mapping carries the directory
// (polyforge#291); a directory no Cell maps falls back to the routed Cell's
// file and its "unmapped" hint. It never writes .polyforge.yaml.

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { go, GoTyped, marshal } from '../../../../../packages/contract/index.ts';
import { WrappedError } from '@polyforge/kernel';
import { DefaultProfile } from '@polyforge/settings';
import { HostSet, initMemoryPolicy } from '../../../../../packages/settings/src/index.ts';
import { diagnosticString } from '@polyforge/kernel';
import { init as initLayout, ScratchDir, WwwDir, type InitResult } from '../../../../../packages/workspace/src/index.ts';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { out } from '../../render/index.ts';
import { noStationAnswer } from '../../transport/index.ts';
import { configReload } from './config.ts';
import { configDaemon } from './scope.ts';
import { configKeyProject, configScope, scopePath } from './scope.ts';
import { put } from './common.ts';

/** One Cell whose mapping carries the init directory (Go initTarget). */
interface InitTarget {
  profile: string;
  path: string;
  memory_policy: string;
}

const targetT = go.struct<InitTarget>('cli.initTarget', () => [
  go.field('profile', go.string),
  go.field('path', go.string),
  go.field('memory_policy', go.string),
]);

const initFields = () => [
  go.field('workspace', go.string),
  go.field('scratch', go.string),
  go.field('www', go.string),
  go.field('notes_file', go.string),
  go.field('notes_path', go.string),
  go.field('memory_policy', go.string),
];
const oneT = go.struct<InitResult & { memory_policy: string; hint: string }>('cli.initOne', () => [...initFields(), go.field('hint', go.string, 'omitempty')]);
const cellsT = go.struct<InitResult & { memory_policy: string; cells: InitTarget[]; hint: string }>('cli.initCells', () => [
  ...initFields(),
  go.field('cells', go.slice(targetT)),
  go.field('hint', go.string, 'omitempty'),
]);

export const initVerb: Verb = {
  usage: 'pf init [<workspace-dir>]   (default: the current directory)',
  setup() {},
  async run(cli, _fs, args) {
    const dirs: string[] = [];
    let host = false;
    for (const a of args) {
      if (a === '--host' || a === '-host') {
        host = true;
        continue;
      }
      dirs.push(a);
    }
    if (dirs.length > 1) throw new Error(`init: at most one workspace directory, got [${dirs.join(' ')}]`);
    const r = await initWorkspace(cli, { dir: dirs[0], host });
    if (cli.json) return out(cli, marshal(go.any, r.doc));
    for (const line of r.lines) put(cli.stdout, line + '\n');
  },
};

/** What one init did: its --json document and its text lines. */
export interface InitOutcome {
  doc: GoTyped;
  lines: string[];
}

/** `pf init [<dir>] [--host]` without argv (the station's, F1): dir "" / undefined = the current directory. */
export async function initWorkspace(cli: CliContext, input: { dir?: string; host?: boolean }): Promise<InitOutcome> {
  const host = input.host === true;
  const dirs = input.dir !== undefined ? [input.dir] : [];
  const abs = resolve(cli.cwd, dirs[0] ?? '.');
  let isDir = false;
  try {
    isDir = statSync(abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`init: workspace directory ${abs} does not exist — create it first (pf init never creates the workspace itself)`);
  // every Cell mapping the directory gets its block in its own file (polyforge#291), unless the invocation names one scope itself
  let targets: InitTarget[] = [];
  if (!host && cli.configPath === '' && !cli.explicitProfile()) {
    try {
      targets = initTargets(HostSet.load(''), abs);
    } catch {
      targets = [];
    }
  }
  if (targets.length > 0) return initCells(cli, layout(abs), abs, targets);
  // the routed Cell's own file — the scope selection `pf config` makes (polyforge#18)
  let scope;
  try {
    scope = await configScope(cli, { host, project: configKeyProject(dirs), validate: dirs[0] === 'validate' });
  } catch (err) {
    throw new WrappedError('init: ', err);
  }
  const res = layout(abs);
  const cfgPath = scopePath(cli, scope);
  let policy: string;
  try {
    policy = await initMemoryPolicy(cfgPath, abs);
  } catch (err) {
    throw new WrappedError('init: ', err);
  }
  let hint = '';
  if (policy === 'unmapped') {
    hint = `${abs} is not mapped in ${cfgPath}: map it first with a [workspace.${diagnosticString(abs)}] section (\`pf config set '[workspace.${diagnosticString(abs)}]' projects=<a,b>\`), then re-run \`pf init\` to write its default memory_policy block`;
  } else if (policy === 'inserted') {
    // the family is next-claim: a running station reloads; no station is no note, a refusal is reported
    try {
      await configReload(configDaemon(cli, scope));
    } catch (err) {
      hint = 'the running daemon refused the reload: ' + (err as Error).message;
    }
  }
  const lines = [`workspace ${res.workspace}`, `  ${ScratchDir}/  ${res.scratch}`, `  ${WwwDir}/  ${res.www}`, `  ${res.notes_path}  layout section ${res.notes_file}`,
    `  ${cfgPath}  [memory_policy.${diagnosticString(abs)}.default] ${policy}`, ...(hint !== '' ? [`  note: ${hint}`] : [])];
  return { doc: new GoTyped(oneT, { ...res, memory_policy: policy, hint }), lines };
}

/** workspace.Init, its error prefixed "init: ". */
function layout(abs: string): InitResult {
  try {
    return initLayout(abs);
  } catch (err) {
    throw new WrappedError('init: ', err);
  }
}

/** Go initTargets: every Cell of the set — the default Cell first, then the valid named Cells in profile order — whose mapping carries ws. */
function initTargets(set: HostSet, ws: string): InitTarget[] {
  const out: InitTarget[] = [];
  if (set.host.mapping.projectsOf(ws) !== null) out.push({ profile: DefaultProfile, path: set.hostPath, memory_policy: '' });
  for (const c of set.hubs) {
    if (c.invalid === '' && c.cfg !== null && c.cfg.mapping.projectsOf(ws) !== null) out.push({ profile: c.profile, path: c.path, memory_policy: '' });
  }
  return out;
}

/**
 * Go initCells: ws's default memory_policy block into every target Cell's
 * file (each idempotent), and a reload asked of the running Host for each
 * Cell that got one.
 */
async function initCells(cli: CliContext, res: InitResult, ws: string, targets: InitTarget[]): Promise<InitOutcome> {
  let summary = 'unchanged';
  const hints: string[] = [];
  for (const t of targets) {
    try {
      t.memory_policy = await initMemoryPolicy(t.path, ws);
    } catch (err) {
      throw new WrappedError(`init: Cell ${t.profile}: `, err);
    }
    if (t.memory_policy !== 'inserted') continue;
    summary = 'inserted';
    try {
      await configReload(cli.engineFor(t.profile, cli.hostSocket()));
    } catch (err) {
      if (!noStationAnswer(err)) hints.push(`Cell ${t.profile}: the running daemon refused the reload: ${(err as Error).message}`);
    }
  }
  const lines = [`workspace ${res.workspace}`, `  ${ScratchDir}/  ${res.scratch}`, `  ${WwwDir}/  ${res.www}`, `  ${res.notes_path}  layout section ${res.notes_file}`,
    ...targets.map((t) => `  ${t.path}  [memory_policy.${diagnosticString(ws)}.default] ${t.memory_policy}`), ...hints.map((h) => `  note: ${h}`)];
  return { doc: new GoTyped(cellsT, { ...res, memory_policy: summary, cells: targets, hint: hints.join('; ') }), lines };
}
