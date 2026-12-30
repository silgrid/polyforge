import { basename, join, resolve } from 'node:path';
import { statSync } from 'node:fs';
import { LANE_FORMAT, LANE_TRIAL_PATHS, LANE_TRIAL_UNCHECKED } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { CliContext, Verb } from '../../kernel/index.ts';
import { authoringErrors, inspectLanes, readLaneDirectory, workflow } from '@polyforge/workflow/host';
import type { LaneHeader, LaneRead } from '@polyforge/contract';
import { readHostFacts, runTrial } from '@polyforge/execution';
import { runActions } from './runs.ts';

async function rootsOf(cli: CliContext, verb: string) {
  const roots = await cli.laneRoots();
  if (!roots) throw new Error(`${verb}: no lane set — the station does not answer or names no workflows dir; start the station (open the Polyforge app and connect to this host)`);
  return roots;
}

function isDirectory(path: string) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function shownLane(row: LaneRead) {
  return { files: row.files, header: row.header, pin: row.pin };
}

function authoring(dir: string, header: LaneHeader) {
  return authoringErrors(header).map(error => `${join(dir, 'LANE.md')}: ${error}`);
}

async function validate(cli: CliContext, paths: string[]) {
  const lanes: { name: string; dir: string; errors: string[]; ok: boolean; note?: string }[] = [];
  if (!paths.length) {
    const roots = await rootsOf(cli, 'workflow validate');
    for (const { name, dir, header, errors: unreadable, sameNameAsBuiltin } of await inspectLanes(roots)) {
      const errors = header ? [...unreadable, ...authoring(dir, header)] : unreadable;
      const note = sameNameAsBuiltin ? { note: `a built-in lane is also named ${name}; this custom one is used until it is renamed` } : {};
      lanes.push({ name, dir, errors, ok: !errors.length, ...note });
    }
    if (!lanes.length) throw new Error(`workflow validate: no lanes in ${roots.factory} or ${roots.custom}`);
  }
  for (const path of paths) {
    const dir = resolve(cli.cwd, path);
    const errors: string[] = [];
    let laneName = basename(dir);
    try {
      const { header } = await readLaneDirectory(dir);
      laneName = header.lane;
      errors.push(...authoring(dir, header));
    } catch (e) { errors.push(`${join(dir, 'LANE.md')}: ${errorText(e)}`); }
    lanes.push({ name: laneName, dir, errors, ok: !errors.length });
  }
  const ok = lanes.every(l => l.ok);
  if (cli.json) cli.stdout.write(JSON.stringify({ format: LANE_FORMAT, lanes, ok }) + '\n');
  else for (const r of lanes) {
    cli.stdout.write(`${r.ok ? 'ok  ' : 'fail'}  ${r.name}  ${r.dir}${r.ok ? '' : ` (${r.errors.length} contract error(s))`}\n`);
    for (const e of r.errors) cli.stdout.write(`      ${e}\n`);
    if (r.note) cli.stdout.write(`      note: ${r.note}\n`);
  }
  if (!ok) throw new Error('workflow validate: lanes with contract errors — see the report above');
}

async function readLane(cli: CliContext, verb: string, args: string[]) {
  if (args.length !== 1) throw new Error(`${verb}: name one lane (a lane name or a lane directory), got ${args.length} argument(s)`);
  const lane = args[0]!;
  if (!lane.includes('/') && !lane.startsWith('.')) return workflow(await rootsOf(cli, verb)).lanes.read(lane);
  const dir = resolve(cli.cwd, lane);
  if (!isDirectory(dir)) throw new Error(`${verb}: ${lane} is not a lane directory`);
  return readLaneDirectory(dir);
}

async function trial(cli: CliContext, args: string[]) {
  const result = await runTrial(await readLane(cli, 'workflow trial', args));
  if (cli.json) cli.stdout.write(JSON.stringify(result) + '\n');
  else if (!result.missing) {
    const print = (line: string) => cli.stdout.write(line + '\n');
    const wide = (text: string, width: number) => text + ' '.repeat(width - 2 * text.length);
    const indent = ' '.repeat(8);
    for (const { path, status, steps, end, at, reason, engine, extra } of result.paths) {
      const shown = { pass: [...steps, ...end && end !== 'done' ? [end] : []].join(' → '), fail: at ? `停在 ${at}` : '', na: `（${reason}）` }[status];
      print(`${wide({ pass: '通过', fail: '没通过', na: '不适用' }[status], 8)}${wide(LANE_TRIAL_PATHS[path], 14)}${shown}`.trimEnd());
      for (const why of engine) print(`${indent}真票的检查：${why}`);
      for (const why of extra) print(`${indent}试跑另查的：${why}`);
    }
    for (const why of result.problems) print(`试跑另查的：${why}`);
    print(`没有查：${LANE_TRIAL_UNCHECKED}`);
  }
  if (result.missing) throw new Error('workflow trial: 还没有试跑数据：在工作流目录里写 trial.yaml');
  if (!result.ok) throw new Error('workflow trial: 试跑没通过，见上面');
}

const workflowVerb: Verb = {
  usage: 'pf workflow start <lane> [--text <text|@file>] [--project <project>] [--param NAME=VALUE]...\npf workflow status [<run>] | stop <run> | continue <run> [--text <text|@file>]\n' +
    'pf workflow [list]\npf [--json] workflow validate [<lane-dir>…]\npf [--json] workflow trial <lane|lane-dir>\npf workflow show <lane|lane-dir>',
  setup() {},
  async run(cli, _fs, args) {
    const [sub = 'list', ...paths] = args;
    if (Object.hasOwn(runActions, sub)) return runActions[sub]!(cli, paths);
    const flag = args.find((arg) => arg.startsWith('-'));
    if (flag) throw new Error(`workflow: ${flag}: pf workflow ${sub} takes no flags (see \`pf help workflow\`)`);
    if (sub === 'validate') return validate(cli, paths);
    if (sub === 'trial') return trial(cli, paths);
    if (sub !== 'show' && (sub !== 'list' || paths.length)) throw new Error(`workflow: unexpected arguments ${args.join(' ')}; the subcommands are \`start\`, \`status\`, \`stop\`, \`continue\`, \`list\`, \`validate\`, \`trial\` or \`show\``);
    const emit = (value: unknown) => { cli.stdout.write(JSON.stringify(value) + '\n'); };
    if (sub === 'show') return emit(shownLane(await readLane(cli, 'workflow show', paths)));
    const { reachable, laneRoots } = await readHostFacts(cli);
    if (!laneRoots) {
      const reason = reachable ? 'the daemon reports no workflows dir' :
        "the daemon is not reachable, so its installed workflows dir is unknown; start the station (open the Polyforge app and connect to this host)";
      return emit({ format: LANE_FORMAT, lanes: [], daemon_reachable: reachable, reason });
    }
    const rows = await inspectLanes(laneRoots);
    emit({ format: LANE_FORMAT, custom_dir: laneRoots.custom, lanes: rows.map(({ name, source, dir, header, errors }) => ({ name, source, dir, header, errors })) });
  },
};

export const verbs: Record<string, Verb> = { workflow: workflowVerb };
