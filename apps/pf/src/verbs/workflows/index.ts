import { basename, join, resolve } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { LANE_FORMAT } from '@polyforge/contract';
import { loadRehearsal } from '@polyforge/execution';
import { errorText } from '@polyforge/kernel';
import type { CliContext, Verb } from '../../kernel/index.ts';
import { inspectLanes, lanesAt, readLaneDirectory } from '@polyforge/workflow';
import type { LaneRead } from '@polyforge/contract';
import { readHostFacts } from '@polyforge/execution';
import { cwdWorkspace, onlyFlags, stringFlag } from './common.ts';

async function rootOf(cli: CliContext, verb: string) {
  const root = await cli.workflowsDir();
  if (!root) throw new Error(`${verb}: no lane set — the station does not answer or names no workflows dir; start the station (the host's service manager runs it)`);
  return root;
}

function isDirectory(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function readDir(dir: string): Promise<LaneRead> {
  return readLaneDirectory(dir);
}

function shownLane(row: LaneRead) {
  return { files: row.files, header: row.header, pin: row.pin };
}

function rehearsalReport(dir: string) {
  try {
    const errors = loadRehearsal(readFileSync(dir, 'utf8')).errors.map(e => ({ code: e.code, file: dir, line: 0, path: e.path, message: e.message }));
    return { name: 'rehearsal', dir, ok: !errors.length, errors };
  } catch (e) {
    return { name: 'rehearsal', dir, ok: false, errors: [{ code: 'RHS-110', file: dir, line: 0, path: '', message: errorText(e) }] };
  }
}

async function validate(cli: CliContext, paths: string[], workspace: string) {
  const lanes: { name: string; dir: string; errors: string[]; ok: boolean }[] = [];
  const rehearsals: ReturnType<typeof rehearsalReport>[] = [];
  if (!paths.length) {
    if (workspace && !isDirectory(resolve(cli.cwd, workspace))) {
      throw new Error(`workflows validate: --workspace ${workspace} is not a directory`);
    }
    const root = await rootOf(cli, 'workflows validate');
    const ws = workspace ? resolve(cli.cwd, workspace) : (await cwdWorkspace(cli, cli.cwd)).workspace;
    const inspected = await inspectLanes(root, ws ?? '');
    for (const { name, dir, errors } of inspected) lanes.push({ name, dir, errors, ok: !errors.length });
    if (!lanes.length) {
      if (inspected.state === 'uninitialized') throw new Error(`workflows validate: workspace ${ws ?? '(current)'} has no initialized workflow manifest in ${root}`);
      if (inspected.state === 'empty') throw new Error(`workflows validate: no installed lanes in ${ws ?? '(current)'}`);
      throw new Error(`workflows validate: no lanes in ${root}`);
    }
  }
  for (const path of paths) {
    const dir = resolve(cli.cwd, path);
    if (basename(dir) === 'rehearsal.json') {
      rehearsals.push(rehearsalReport(dir));
      continue;
    }
    const errors: string[] = [];
    let laneName = basename(dir);
    try { laneName = (await readDir(dir)).header.lane; } catch (e) { errors.push(`${join(dir, 'LANE.md')}: ${errorText(e)}`); }
    lanes.push({ name: laneName, dir, errors, ok: !errors.length });
  }
  const rows = [...lanes, ...rehearsals];
  const ok = rows.every(l => l.ok);
  if (cli.json) cli.stdout.write(JSON.stringify({ format: LANE_FORMAT, lanes, rehearsals, ok }) + '\n');
  else for (const r of rows) {
    cli.stdout.write(`${r.ok ? 'ok  ' : 'fail'}  ${r.name}  ${r.dir}${r.ok ? '' : ` (${r.errors.length} contract error(s))`}\n`);
    for (const e of r.errors) cli.stdout.write(`      ${typeof e === 'string' ? e : `${e.code} ${e.file} ${e.path}: ${e.message}`}\n`);
  }
  if (!ok) throw new Error(`workflows validate: ${lanes.some(l => !l.ok) ? 'lanes' : 'rehearsal declarations'} with contract errors — see the report above`);
}

export const workflowsVerb: Verb = {
  usage: 'pf workflows [list] [--cwd <dir>]\npf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]\npf workflows show <lane|lane-dir> [--cwd <dir>]',
  setup(fs) {
    fs.string('cwd', '', 'a directory inside a mapped workspace');
    fs.string('workspace', '', 'validate factory and workspace lanes');
  },
  async run(cli, fs, args) {
    const [sub = 'list', ...paths] = args;
    if (sub === 'validate') {
      onlyFlags(fs, 'workflows validate', 'workspace');
      return validate(cli, paths, stringFlag(fs, 'workspace'));
    }
    onlyFlags(fs, sub === 'show' ? 'workflows show' : 'workflows', 'cwd');
    if (sub !== 'show' && (sub !== 'list' || paths.length)) throw new Error(`workflows: unexpected arguments ${args.join(' ')}; the subcommands are \`list\`, \`validate\` or \`show\``);
    const emit = (value: unknown) => { cli.stdout.write(JSON.stringify(value) + '\n'); };
    const cwd = stringFlag(fs, 'cwd');
    if (sub === 'show') {
      if (paths.length !== 1) throw new Error(`workflows show: name one lane (a lane name or a lane directory), got ${paths.length} argument(s)`);
      if (cwd && !isDirectory(resolve(cli.cwd, cwd))) throw new Error(`workflows show: --cwd ${cwd} is not a directory`);
      const lane = paths[0]!;
      if (lane.includes('/') || lane.startsWith('.')) {
        const dir = resolve(cli.cwd, lane);
        if (!isDirectory(dir)) throw new Error(`workflows show: ${lane} is not a lane directory`);
        return emit(shownLane(await readDir(dir)));
      }
      const factory = await rootOf(cli, 'workflows show');
      const { workspace } = await cwdWorkspace(cli, cwd || cli.cwd);
      return emit(shownLane(await lanesAt(factory, workspace ?? '').read(paths[0]!)));
    }
    const { reachable, workflowsDir } = await readHostFacts(cli);
    const { workspace, projects, projectCells } = await cwdWorkspace(cli, cwd || cli.cwd);
    const listing = { format: LANE_FORMAT, workspace, projects, cells: projectCells && Object.fromEntries(projectCells) };
    if (!workflowsDir) {
      const reason = reachable ? 'the daemon reports no workflows dir' :
        "the daemon is not reachable, so its installed workflows dir is unknown; start the station (the host's service manager runs it)";
      return emit({ ...listing, lanes: [], daemon_reachable: reachable, reason });
    }
    const rows = await inspectLanes(workflowsDir, workspace ?? '');
    emit({ ...listing, lanes: rows.map(({ name, source, dir, header, errors }) => ({ name, source, dir, header, errors })) });
  },
};

export const verbs: Record<string, Verb> = { workflows: workflowsVerb };
