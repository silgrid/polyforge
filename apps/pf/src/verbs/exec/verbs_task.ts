// verbs_task.ts — `pf task` (Go:
// internal/polyforge/cli/verbs_task.go): the one-shot task agents on the
// station — list, show, cancel.
//
// Not ported: `task spawn` and its six flags (cut-list D10, TS-SPLIT §9.1
// C-3): the session's own sub-agents run read-only errands; task.ParseDuration
// /ParseTokens served spawn only. The ops taskList and taskShow are shared
// with the station (F1 calls them directly).

import { cli as cliT, decode, encodeDocument, marshal, quote } from '@polyforge/contract/host';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { type FlagSet } from '../../kernel/flag.ts';
import { WrappedError, diagnosticString } from '@polyforge/kernel';
import { durationText as formatDuration } from '../../kernel/duration.ts';
import { taskList, taskShow } from '@polyforge/execution';
import type { Op, RawJSON } from '@polyforge/execution';
import { finish, finishRead, printTable } from '../../render/index.ts';
import { taskCancel, taskListRoute, taskShowRoute } from '../../transport/daemon.ts';
import { formatRFC3339, isZeroTime, replyFields, text, timeMs } from '../../shared/response.ts';

/** The GET /task/list answer. */
interface TaskListDoc {
  tasks?: cliT.TaskTask[] | null;
}

function taskPage(source: string): TaskListDoc {
  const { tasks } = replyFields(source);
  if (tasks == null) return {};
  if (!Array.isArray(tasks)) throw new Error('json: cannot unmarshal ' + typeof tasks + ' into Go value of kind slice');
  return { tasks: tasks.map(task => decode(cliT.TaskTask, encodeDocument(task))) };
}

const str = (fs: FlagSet, name: string): string => fs.lookup(name)!.value.string();

export const taskVerb: Verb = {
  usage: 'pf task list [--json]\n' +
    '       pf task show <id> [--json]\n' +
    '       pf task cancel <id>',
  setup(fs) {
    // --json also works after the verb (`pf task show <id> --json`): mirrored into the invocation before dispatch
    fs.bool('json', false, 'machine-readable output');
  },
  async run(cli, fs, args) {
    // Go: ctx.JSON = true — the post-position --json governs the output and the error envelope alike
    if (str(fs, 'json') === 'true') (cli as { json: boolean }).json = true;
    if (args.length === 0) throw new Error('task: expected list|show|cancel (see `pf help task`)');
    switch (args[0]) {
      case 'list':
        return taskListVerb(cli);
      case 'show':
        if (args.length !== 2) throw new Error('task show: expected exactly one task id');
        return taskShowVerb(cli, args[1]!);
      case 'cancel': {
        if (args.length !== 2) throw new Error('task cancel: expected exactly one task id');
        const raw = await taskCancel(await cli.engine(), args[1]!);
        finish(cli, raw, () => cli.stdout.write(`cancelling ${args[1]!}\n`));
        return;
      }
    }
    throw new Error(`task: unknown action ${diagnosticString(args[0]!)} (expected list|show|cancel)`);
  },
};

/** task.Task.Age, truncated to the second (time.Duration.Truncate(time.Second).String()). */
function ageText(createdAt: string | Date | undefined, now: Date): string {
  const created = timeMs(createdAt);
  if (isZeroTime(createdAt) || now.getTime() < created) return '0s';
  return formatDuration(BigInt(Math.floor((now.getTime() - created) / 1000)) * 1_000_000_000n);
}

/** Go taskList: the routed Cell's tasks; in a directory several Cells map, every candidate Cell's. */
async function taskListVerb(cli: CliContext): Promise<void> {
  const cells = await cli.candidateCells();
  if (cells !== null && cells.length > 1) return taskListAcrossCells(cli, cells);
  const raw = await taskList(await cli.opContext());
  finishRead(cli, raw, taskPage, (doc) => {
    const now = cli.now();
    const rows = (doc.tasks ?? []).map((t) => [t.id ?? '', t.spec?.project ?? '', t.state ?? '', ageText(t.created_at, now)]);
    printTable(cli.stdout, ['ID', 'PROJECT', 'STATE', 'AGE'], rows);
  });
}

/** Go taskListAcrossCells: every candidate Cell's tasks in Cell order, each naming its Cell (a CELL column; `cell` on every --json task). */
async function taskListAcrossCells(cli: CliContext, cells: string[]): Promise<void> {
  const all: { cell: string; task: cliT.TaskTask }[] = [];
  for (const profile of cells) {
    let raw: RawJSON;
    try {
      raw = await taskListRoute(await cli.forCell(profile).engine());
    } catch (e) {
      throw new WrappedError(`task list: Cell ${profile}: `, e);
    }
    let one: TaskListDoc;
    try {
      one = taskPage(text(raw));
    } catch (e) {
      throw new WrappedError(`task list: Cell ${profile}: `, e);
    }
    for (const t of one.tasks ?? []) all.push({ cell: profile, task: t });
  }
  // struct{ task.Task; Cell string `json:"cell"` }: the task's fields, then cell
  const items = all.map(({ cell, task }) => marshal(cliT.TaskTask, task).slice(0, -1) + ',"cell":' + quote(cell) + '}');
  const raw = Buffer.from(`{"tasks":[${items.join(',')}]}`, 'utf8');
  finish(cli, raw, () => {
    const now = cli.now();
    const rows = all.map(({ cell, task: t }) => [cell, t.id ?? '', t.spec?.project ?? '', t.state ?? '', ageText(t.created_at, now)]);
    printTable(cli.stdout, ['CELL', 'ID', 'PROJECT', 'STATE', 'AGE'], rows);
  });
}

/** A time.Duration in nanoseconds from the wire, truncated to whole seconds when asked. */
function durationText(ns: number | bigint | undefined, truncate: boolean): string {
  let v = BigInt(ns ?? 0);
  if (truncate) v -= v % 1_000_000_000n;
  return formatDuration(v);
}

/** The stuck-detection causes a task attempt records (rules 0, 2, 3); any other cause is a failed run. */
const stuckCauses = new Set(['harness_silent', 'model_hung', 'tool_hung']);

/** Go taskShow: one task's record and its report. */
async function taskShowVerb(cli: CliContext, id: string): Promise<void> {
  const raw = await taskShow(await cli.opContext(), { id });
  finishRead(cli, raw, source => decode(cliT.TaskTask, source), (t) => {
    let b = `id: ${t.id ?? ''}\nproject: ${t.spec?.project ?? ''}\n`;
    b += `state: ${t.state ?? ''}\ncreated: ${formatRFC3339(t.created_at)}\n`;
    if (!isZeroTime(t.ended_at)) b += `ended: ${formatRFC3339(t.ended_at)}\n`;
    b += `wall: ${durationText(t.wall_consumed_ns, true)} of ${durationText(t.spec?.max_duration_ns, false)}\n`;
    b += `tokens: ${String(t.tokens_consumed ?? 0)} of ${String(t.spec?.max_tokens ?? 0)}\n`;
    if (t.candidate) b += `candidate: ${t.candidate}\n`;
    if (t.error) b += `error: ${t.error}\n`;
    // the candidates the stuck detection ended and the runs a transient failure ended (G9FIX)
    for (const a of t.attempts ?? []) {
      const label = stuckCauses.has(a.cause ?? '') ? 'stuck' : 'failed';
      b += `${label}: ${a.candidate ?? ''} (${a.cause ?? ''}): ${a.evidence ?? ''}\n`;
    }
    if (t.truncated) b += 'truncated: true\n';
    b += `\n${t.report ?? ''}\n`;
    cli.stdout.write(b);
  });
}
