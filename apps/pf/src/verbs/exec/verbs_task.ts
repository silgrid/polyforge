// verbs_task.ts — `pf task` (polyforge#286 dev.29 C5; Go:
// internal/polyforge/cli/verbs_task.go): the one-shot task agents on the
// station — list, show, cancel, and the running analysis task's one write
// (`pf task analysis-write`, polyforge#72).
// A running task's one project read: `pf task queue`.
//
// Not ported: `task spawn` and its six flags (cut-list D10, TS-SPLIT §9.1
// C-3): the session's own sub-agents run read-only errands; task.ParseDuration
// /ParseTokens served spawn only. The ops taskList and taskShow are shared
// with the station (F1 calls them directly).

import { cli as cliT, decode, encodeDocument, marshal, quote } from '../../../../../packages/contract/index.ts';
import { WrappedError } from '@polyforge/kernel';
import type { Verb } from '../../kernel/command.ts';
import type { CliContext } from '../../kernel/context.ts';
import { type FlagSet } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import { durationText as formatDuration } from '../../kernel/duration.ts';
import type { Op, RawJSON } from '../../kernel/op.ts';
import { finish, finishRead, printTable } from '../../render/index.ts';
import { taskAnalysisWrite as analysisWriteRoute, taskCancel, taskListRoute, taskShowRoute, taskWorkItems } from '../../transport/daemon.ts';
import { readValueOrStdin } from '../../shared/input.ts';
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

/** The taskList op: the routed Cell's tasks (GET /task/list), raw. */
export const taskList: Op<void, RawJSON> = async (ctx) => taskListRoute(ctx.engine);

/** The taskShow op: one task (GET /task/show/{id}), raw. */
export const taskShow: Op<{ id: string }, RawJSON> = async (ctx, input) => taskShowRoute(ctx.engine, input.id);

const str = (fs: FlagSet, name: string): string => fs.lookup(name)!.value.string();

export const taskVerb: Verb = {
  usage: 'pf task list [--json]\n' +
    '       pf task show <id> [--json]\n' +
    '       pf task cancel <id>\n' +
    '       pf task analysis-write --content <text|@file|->   (a running analysis task only)\n' +
    '       pf task queue [--q <keyword>] [--json]   (a running task only)',
  setup(fs) {
    // the analysis task's one write (polyforge#72): the current draft of its ticket's `## 分析` section
    fs.string('content', '', "analysis-write: the current draft of the analyzed ticket's `## 分析` section (<text|@file|->; each write replaces the section with the latest draft)");
    fs.string('q', '', 'queue: search the work items finished before the listed window for this keyword instead');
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
      case 'analysis-write':
        return taskAnalysisWrite(cli, fs, args.slice(1));
      case 'queue':
        if (args.length !== 1) throw new Error('task queue takes flags only (--q <keyword>, --json)');
        return taskQueueVerb(cli, trimSpace(str(fs, 'q')));
    }
    throw new Error(`task: unknown action ${diagnosticString(args[0]!)} (expected list|show|cancel|analysis-write|queue)`);
  },
};

/**
 * Go taskAnalysisWrite (polyforge#72 AC3): the running analysis task's one
 * write — its current draft of the analyzed ticket's `## 分析` section; the
 * station binds the ticket from the task's own record.
 */
async function taskAnalysisWrite(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  if (args.length !== 0) throw new Error('task analysis-write takes flags only (--content <text|@file|->)');
  const content = trimSpace(str(fs, 'content'));
  if (content === '') throw new Error('task analysis-write: --content <text|@file|-> is required (the current draft of the `## 分析` section — each write replaces the section with your latest draft)');
  let draft: string;
  try {
    draft = readValueOrStdin(cli, content);
  } catch (e) {
    throw new WrappedError('task analysis-write: ', e);
  }
  const raw = await analysisWriteRoute(await cli.engine(), draft);
  finish(cli, raw, () => cli.stdout.write('已写入 ## 分析（整节替换为最新草稿）\n'));
}

/** One GET /task/work-items row. */
interface WorkItemRow {
  slug?: string;
  status?: string;
  goal?: string;
  closed_at?: string;
  components?: string[] | null;
  foundational?: boolean | null;
  paths?: string[] | null;
  local?: { current_step?: string; changed?: string[] | null } | null;
}
interface WorkItemsDoc {
  since?: string;
  last_release_at?: string;
  q?: string;
  items?: WorkItemRow[] | null;
}

/**
 * `pf task queue`: the work items of the running task's project — unfinished ones and those finished since the
 * window's start, or with --q the older finished ones matching a keyword. --json re-emits the station's answer.
 */
async function taskQueueVerb(cli: CliContext, q: string): Promise<void> {
  const raw = await taskWorkItems(await cli.engine(), q);
  finish(cli, raw, () => {
    const doc = JSON.parse(text(raw)) as WorkItemsDoc;
    const items = doc.items ?? [];
    let b = q === ''
      ? `${items.length} work item(s): unfinished, and finished since ${doc.since ?? ''} (older: pf task queue --q <keyword>)\n`
      : `${items.length} work item(s) finished before ${doc.since ?? ''} matching ${diagnosticString(q)}\n`;
    for (const w of items) {
      const found = w.foundational === true ? 'foundational' : w.foundational === false ? 'not foundational' : 'foundational unknown';
      const comps = w.components === null || w.components === undefined ? 'components unknown' : w.components.length === 0 ? 'no components' : w.components.join(', ');
      b += `\n${w.slug ?? ''}  ${w.status ?? ''}${(w.closed_at ?? '') !== '' ? ' ' + w.closed_at : ''}  ${found}  ${comps}\n`;
      b += `  goal: ${w.goal ?? ''}\n`;
      if ((w.paths ?? []).length > 0) b += `  paths: ${w.paths!.join(', ')}\n`;
      if (w.local) b += `  running here: step ${w.local.current_step || '-'}; changed: ${(w.local.changed ?? []).join(', ') || 'nothing yet'}\n`;
    }
    cli.stdout.write(b);
  });
}

/** task.Task.Age, truncated to the second (time.Duration.Truncate(time.Second).String()). */
function ageText(createdAt: string | Date | undefined, now: Date): string {
  const created = timeMs(createdAt);
  if (isZeroTime(createdAt) || now.getTime() < created) return '0s';
  return formatDuration(BigInt(Math.floor((now.getTime() - created) / 1000)) * 1_000_000_000n);
}

/** Go taskList: the routed Cell's tasks; in a directory several Cells map, every candidate Cell's (polyforge#291). */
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
    // the candidates the stuck detection ended (polyforge#72 AC9) and the runs a transient failure ended (G9FIX)
    for (const a of t.attempts ?? []) {
      const label = stuckCauses.has(a.cause ?? '') ? 'stuck' : 'failed';
      b += `${label}: ${a.candidate ?? ''} (${a.cause ?? ''}): ${a.evidence ?? ''}\n`;
    }
    if (t.truncated) b += 'truncated: true\n';
    b += `\n${t.report ?? ''}\n`;
    cli.stdout.write(b);
  });
}
