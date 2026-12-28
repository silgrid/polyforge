import { basename, join, resolve } from 'node:path';
import { statSync } from 'node:fs';
import { LANE_FORMAT } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import type { CliContext, Verb } from '../../kernel/index.ts';
import { authoringErrors, inspectLanes, readLaneDirectory, workflow } from '@polyforge/workflow/host';
import type { LaneHeader, LaneRead } from '@polyforge/contract';
import { readHostFacts } from '@polyforge/execution';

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
    const roots = await rootsOf(cli, 'workflows validate');
    for (const { name, dir, header, errors: unreadable, sameNameAsBuiltin } of await inspectLanes(roots)) {
      const errors = header ? [...unreadable, ...authoring(dir, header)] : unreadable;
      const note = sameNameAsBuiltin ? { note: `a built-in lane is also named ${name}; this custom one is used until it is renamed` } : {};
      lanes.push({ name, dir, errors, ok: !errors.length, ...note });
    }
    if (!lanes.length) throw new Error(`workflows validate: no lanes in ${roots.factory} or ${roots.custom}`);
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
  if (!ok) throw new Error('workflows validate: lanes with contract errors — see the report above');
}

export const workflowsVerb: Verb = {
  usage: 'pf workflows [list]\npf [--json] workflows validate [<lane-dir>…]\npf workflows show <lane|lane-dir>',
  setup() {},
  async run(cli, _fs, args) {
    const flag = args.find((arg) => arg.startsWith('-'));
    if (flag) throw new Error(`workflows: ${flag}: pf workflows takes no flags (see \`pf help workflows\`)`);
    const [sub = 'list', ...paths] = args;
    if (sub === 'validate') return validate(cli, paths);
    if (sub !== 'show' && (sub !== 'list' || paths.length)) throw new Error(`workflows: unexpected arguments ${args.join(' ')}; the subcommands are \`list\`, \`validate\` or \`show\``);
    const emit = (value: unknown) => { cli.stdout.write(JSON.stringify(value) + '\n'); };
    if (sub === 'show') {
      if (paths.length !== 1) throw new Error(`workflows show: name one lane (a lane name or a lane directory), got ${paths.length} argument(s)`);
      const lane = paths[0]!;
      if (lane.includes('/') || lane.startsWith('.')) {
        const dir = resolve(cli.cwd, lane);
        if (!isDirectory(dir)) throw new Error(`workflows show: ${lane} is not a lane directory`);
        return emit(shownLane(await readLaneDirectory(dir)));
      }
      return emit(shownLane(await workflow(await rootsOf(cli, 'workflows show')).lanes.read(lane)));
    }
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

export const verbs: Record<string, Verb> = { workflows: workflowsVerb };
