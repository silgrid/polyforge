// schedules.ts — `pf ops schedules [list] | enable|disable <name> | run <name> [--project <p>]`: the routed Cell's
// schedules (the station's GET /ops/schedules and POST /ops/schedules/{enable,disable,run}). enable is this host's
// confirmation of a schedule's exact content (a built-in one switched back on); a schedule that is not built in runs
// on this host only once confirmed. Reach: the operator's pf; a step or task agent is refused by the station.

import { go, type GoType } from '@polyforge/pf-core/contract';
import type { CliContext } from '../../kernel/context.ts';
import type { EngineTransport } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';
import { finishOrRaw } from '../../render/index.ts';

interface Run {
  at: string;
  schedule: string;
  project: string;
  result: string;
  detail: string;
}
interface Row {
  name: string;
  source: string;
  project: string;
  state: string;
  version?: number;
  trigger: string;
  lock: boolean;
  builtin?: string;
  errors?: string[] | null;
  last: Run | null;
}

const RunT: GoType<Run> = go.struct<Run>('cli.scheduleRun', () => [
  go.field('at', go.string), go.field('schedule', go.string), go.field('project', go.string), go.field('result', go.string), go.field('detail', go.string),
]);
const RowT: GoType<Row> = go.struct<Row>('cli.scheduleRow', () => [
  go.field('name', go.string), go.field('source', go.string), go.field('project', go.string), go.field('state', go.string),
  go.field('version', go.int, 'omitempty'), go.field('trigger', go.string), go.field('lock', go.bool), go.field('builtin', go.string, 'omitempty'),
  go.field('errors', go.slice(go.string), 'omitempty'), go.field('last', go.ptr(RunT)),
]);
const ListT = go.struct<{ schedules: Row[] | null }>('cli.scheduleList', () => [go.field('schedules', go.slice(RowT))]);
const RunAnswerT = go.struct<{ run: Run | null; detail: string }>('cli.scheduleRunAnswer', () => [go.field('run', go.ptr(RunT)), go.field('detail', go.string)]);

export const schedulesUsage = 'pf ops schedules [list] | enable|disable <name> | run <name> [--project <p>]  # this host\'s schedules: the built-in ones, the workspace\'s own (.polyforge/schedules/) and the projects\' installed ones; enable confirms one\'s exact content on this host (only then it runs), disable switches it off, run runs it now';

function rowsText(rows: readonly Row[]): string {
  if (rows.length === 0) return 'no schedule on this host\n';
  let b = '';
  for (const r of rows) {
    const where = r.project === '' ? 'global' : r.project;
    const what = r.builtin ? `built-in ${r.builtin}` : r.source + (r.version ? ` v${r.version}` : '');
    b += `${r.name.padEnd(20)} ${r.state.padEnd(11)} ${where.padEnd(14)} ${r.trigger}${r.lock ? ', locked' : ''} · ${what}\n`;
    if (r.last !== null) b += `${''.padEnd(21)}last ${r.last.at} ${r.last.result}${r.last.detail ? ': ' + r.last.detail : ''}\n`;
    for (const e of r.errors ?? []) b += `${''.padEnd(21)}${e}\n`;
  }
  return b;
}

/** opsSchedules: the subcommand (args: what follows `schedules`). */
export async function opsSchedules(cli: CliContext, engine: EngineTransport, args: string[]): Promise<void> {
  let project = '';
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--project' || a === '-project') {
      project = args[++i] ?? '';
      if (project === '') throw new Error('ops schedules: --project needs a value');
    } else if (a.startsWith('--project=')) project = a.slice('--project='.length);
    else pos.push(a);
  }
  const action = pos[0] ?? 'list';
  if (action === 'list') {
    if (pos.length > 1) throw new Error('ops schedules list: takes no argument');
    const raw = await callEngine(engine, 'GET', '/ops/schedules');
    finishOrRaw(cli, raw, ListT, (v) => (cli.stdout.write(rowsText(v.schedules ?? [])), true));
    return;
  }
  if (action !== 'enable' && action !== 'disable' && action !== 'run') throw new Error(`ops schedules: unknown action ${JSON.stringify(action)} (list, enable, disable, run)`);
  if (pos.length !== 2) throw new Error(`ops schedules ${action}: name one schedule`);
  const body = { name: pos[1]!, ...(project !== '' ? { project } : {}) };
  const raw = await callEngine(engine, 'POST', `/ops/schedules/${action}`, { body });
  if (action === 'run') {
    finishOrRaw(cli, raw, RunAnswerT, (v) => {
      cli.stdout.write(v.run === null ? `${v.detail}\n` : `${v.run.schedule} (${v.run.project || 'global'}): ${v.run.result}${v.run.detail ? ': ' + v.run.detail : ''}\n`);
      return true;
    });
    return;
  }
  finishOrRaw(cli, raw, ListT, (v) => (cli.stdout.write(rowsText(v.schedules ?? [])), true));
}
