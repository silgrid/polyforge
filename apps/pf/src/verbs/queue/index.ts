// verbs/queue — `pf queue`, `pf cancel`, `pf recall`, `pf remember` and
// `pf memory` (polyforge#286 dev.29 C2; Go: internal/polyforge/cli/
// verbs_aihub.go:1006-1924). Each verb parses its flags, runs the local
// checks before any request (Go's order, so a refusal sends nothing),
// resolves the Cell at the point Go builds its client, calls the op
// (ops.ts — the station calls the same ops directly, F1) and renders.

import { readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { Plan } from '@polyforge/settings';
import { api, cli as wire, decode, marshal, encodeDocument, OrderedObject, wistatus } from '../../../../../packages/contract/index.ts';
import { GoRawJSON, WrappedError } from '@polyforge/kernel';
import type { CliContext } from '../../kernel/context.ts';
import { FlagSet, parseCommandArgs, StringList, type Ref } from '../../kernel/flag.ts';
import { diagnosticString } from '@polyforge/kernel';
import type { Verb } from '../../kernel/command.ts';
import { emit, finishRead, finishLine, memoryHits, out, renderMemories } from '../../render/index.ts';
import { stationClient } from '../../transport/index.ts';
import { socket } from '@polyforge/contract';
import { errnoText } from '../../transport/uds.ts';
import { laneResolver, type LaneMissing, missingLanesText, readHostFacts, type FactsReader } from '../../shared/lanes.ts';
import { text, workItems } from '../../shared/response.ts';
import { memoryShowWith } from '../../shared/memory.ts';
import { checkPlacementProject, projectRequired, unboundProjectRequired } from '../../shared/placement.ts';
import { mappedItems, pageCursor, queue, queueFilter, type QueueInput } from '@polyforge/workitem';
import {
  memoryRedact, readMemory, recall, recallCheck, recallProjectRequired, redactRefusal, remember, rememberCheck,
  rememberProjectRequired,
} from '@polyforge/memory';
import { markNeedsInteraction, renderMemoryPage, renderWITable, summaryRow, type WIView } from './render.ts';

import { queueMissingLanes } from './lanes.ts';
import type { OpContext } from '../../kernel/op.ts';

export { readMemory, recall } from '@polyforge/memory';

export async function queueItems(ctx: OpContext, plan: Plan, input: QueueInput, facts: FactsReader): Promise<WIView[]> {
  const items = await mappedItems(ctx, plan, input);
  await markNeedsInteraction(items, laneResolver(await facts(), plan));
  return items;
}

export { markNeedsInteraction, renderMemoryPage, renderWITable, type WIView } from './render.ts';
// the shared pieces the ops' callers render and check with (one copy: src/shared)
export {
  decodeMemoryMeta, memoryJSONWithContent, type MemoryMetaView, memoryShowWith, memoryWriterLine, recallTypeFilter, renderMemoryShow,
} from '../../shared/memory.ts';
export { laneResolver, type LaneMissing, missingLanes, missingLanesText, projectLaneSets, readDaemonFacts, type DaemonFacts, type FactsReader } from '../../shared/lanes.ts';
export { projectRequired } from '../../shared/placement.ts';

const str = (fs: FlagSet, name: string): string => (fs.lookup(name)!.value as unknown as Ref<string>).value;
const bool = (fs: FlagSet, name: string): boolean => (fs.lookup(name)!.value as unknown as Ref<boolean>).value;
const int = (fs: FlagSet, name: string): number => (fs.lookup(name)!.value as unknown as Ref<number>).value;

/** The station's facts as Go reads them for the queue marks: GET /status on the Host socket, no Cell named (configDaemon). */
const cliFacts = (cli: CliContext): FactsReader => () => readHostFacts(cli);

// ---------------------------------------------------------------------------
// queue
// ---------------------------------------------------------------------------

const queueVerb: Verb = {
  usage: 'pf queue [--project P] [--status S] [--source SRC] [--bundle L] [--attr <path>=<value>]... [--mine M] [--limit N] [--summary]\n' +
    'pf queue --project P [<filters>] [--limit N] [--summary] --after <cursor>\n' +
    'pf queue --readable [<filters>] [--limit N] [--summary] [--after <cursor>]\n' +
    'pf queue --ready [--project P]\n\n' +
    'Without --project: one merged list over ALL mapped projects (the\n' +
    '[workspace] mapping in config.toml); --project P is passed to aihub\n' +
    'unvalidated (read-only: the mapping governs placement, not knowledge).\n' +
    '--bundle and --attr pass straight through as aihub\'s list filters\n' +
    '(?bundle=L, ?attr=<path>:<value>; each --attr is split at its first\n' +
    '\'=\', the rest is the value verbatim, aihub checks the path), e.g.\n' +
    'pf queue --bundle <lane> --attr x.y=z.\n\n' +
    '--mine any|reported|assigned|ran lists only your own work items (the\n' +
    'user of the AIHub key): reported = you filed it, assigned = assigned to\n' +
    'you (a claim assigns the claiming machine\'s operator), ran = its session\n' +
    'is on a machine you operate (so running or paused), any = one of those.\n' +
    'AIHub filters (?mine=) and echoes the value; an AIHub that predates the\n' +
    'filter ignores it and answers every work item, so an answer without the\n' +
    'echo is refused (exit 1), never shown. It is one of the filters\n' +
    '(<filters>) and cannot be combined with --ready.\n\n' +
    '--summary reads aihub\'s summary list (GET /api/v1/work-items/summary):\n' +
    'the same rows and table without the ticket bodies — no content,\n' +
    'attrs, labels or comments; each row\'s content_facts keep the marks.\n' +
    'An AIHub that predates it answers CORE-404 and the verb fails (no\n' +
    'fall back to the full list).\n\n' +
    'A list answer is one page, newest first (created_at, then id), with\n' +
    'next_cursor: the next page\'s --after value, "" on the last page.\n' +
    '--after continues one project\'s list (--project required) or the\n' +
    '--readable list, with the same filters, --limit and --summary; an\n' +
    'AIHub that predates paging answers no next_cursor and the verb fails.\n\n' +
    '--readable lists every project the routed Cell\'s AIHub key may read,\n' +
    'in one query that names no project: AIHub narrows it to the key (an\n' +
    'admin key reads all projects, a member\'s key its projects, a\n' +
    'project-scoped key that one project). The [workspace] mapping does not\n' +
    'choose the rows. It cannot be combined with --project or --ready; the\n' +
    'output is the --project form\'s (--json: the server\'s page as is).',
  setup(fs) {
    fs.string('project', '', 'project name (optional: absent = all mapped projects, merged; present = passed to aihub unvalidated)');
    fs.bool('ready', false, 'show the ready queue instead of the list');
    fs.bool('readable', false, 'list every project the Cell\'s AIHub key may read, in one query naming no project ' +
      '(AIHub filters by the key; the mapping does not choose the rows; cannot be combined with --project or --ready)');
    fs.string('status', '', 'filter: ' + wistatus.Statuses.join('|'));
    fs.string('source', '', 'filter: who filed it — human|ai|butler|schedule|schedule:<name> (schedule: older rows), passed to aihub as ?source= (list mode only)');
    fs.string('bundle', '', 'filter: the lane (bundle) name, passed to aihub as ?bundle= (list mode only)');
    fs.var(new StringList(), 'attr', 'filter <path>=<value>: the attr at the dot path is that string, passed to aihub as ' +
      '?attr=<path>:<value> (repeatable, all must hold; split at the first \'=\'; list mode only)');
    fs.string('mine', '', 'filter: only your own work items — any|reported|assigned|ran, passed to aihub as ?mine= ' +
      '(list mode only; an AIHub whose answer does not echo it is refused)');
    fs.int('limit', 0, 'cap the list at N items (1..200; default list mode only — ' +
      'cannot be combined with --ready; omitted = the server\'s default cap)');
    fs.bool('summary', false, 'list the summary rows only — no content, attrs, labels or comments ' +
      '(aihub\'s GET /work-items/summary; list mode only, cannot be combined with --ready)');
    fs.string('after', '', 'continue the list after this cursor — a previous page\'s next_cursor ' +
      '(passed to aihub as ?after=; needs --project or --readable, cannot be combined with --ready)');
  },
  async run(cli, fs, args) {
    if (args.length !== 0) throw new Error(`queue: unexpected arguments [${args.join(' ')}]`);
    const project = str(fs, 'project');
    const input: QueueInput = {
      project, readable: bool(fs, 'readable'), ready: bool(fs, 'ready'), summary: bool(fs, 'summary'), status: str(fs, 'status'), source: str(fs, 'source'), bundle: str(fs, 'bundle'),
      attrs: (fs.lookup('attr')!.value as StringList).items, limit: fs.changed('limit') ? int(fs, 'limit') : undefined, after: str(fs, 'after'),
      mine: fs.changed('mine') ? str(fs, 'mine') : undefined,
    };
    // local checks ahead of any config resolution or wire call
    queueFilter(input);
    cli.bindProject(project); // --project names its Cell in a shared directory (polyforge#291)
    // without --project and --readable: every mapped project, merged
    const merged = project === '' && input.readable !== true;
    if (merged) {
      // polyforge#291: in a directory several Cells map, the project-less queue lists every one of them
      const cells = await cli.candidateCells();
      if (cells !== null && cells.length > 1) return queueAcrossCells(cli, cells, input);
    }
    // polyforge#18: the mapping is the routed Cell's (an unreadable one is a loud refusal)
    const { plan, file } = await cli.routedCellMapping();
    if (merged) {
      // polyforge#113: no ambient default project — every mapped project, merged; no mapping at all is a loud refusal
      if (plan.isEmpty()) throw unboundProjectRequired('queue', file);
      return queueMerged(cli, plan, input);
    }
    // exactly one query: an explicit --project passes through to aihub unvalidated; --readable names no
    // project and aihub narrows the list to the key (the mapping only resolves the marks' lanes below)
    const raw = await queue(await cli.opContext(), input);
    if (cli.json) {
      emit(cli, raw);
      return;
    }
    // the items segment; a summary row decodes into the same WIView (its content_facts mark it)
    let items: WIView[];
    try {
      items = workItems(text(raw));
    } catch {
      return;
    }
    const facts = cliFacts(cli);
    await markNeedsInteraction(items, laneResolver(await facts(), plan));
    cli.stdout.write(`${items.length} work item(s)\n`);
    renderWITable(cli.stdout, items);
    await renderMissingLanes(cli, facts, plan, items);
    const next = pageCursor(raw);
    if (next !== undefined && next !== '') cli.stdout.write(`\nmore work items: --after ${next}\n`);
  },
};

/** The WFC-123 line under the human queue table. */
async function renderMissingLanes(cli: CliContext, facts: FactsReader, m: Plan, items: readonly WIView[]): Promise<void> {
  const rows = await queueMissingLanes(facts, m, items);
  if (rows !== null && rows.length > 0) cli.stdout.write(`\n${missingLanesText(rows)}\n`);
}

/** The merged --json document over items: each item whole, or with summary its summary row. */
function queueDoc(items: WIView[], missing: LaneMissing[] | null, summary: boolean): string {
  const rows = items.map(item => {
    if (!summary) return new GoRawJSON(marshal(wire.WIView, item as wire.WIView));
    const row = summaryRow(item);
    const marks = encodeDocument(new OrderedObject([
      ['acceptance_missing', row.acceptance_missing || undefined], ['analysis_missing', row.analysis_missing || undefined],
      ['analysis_unconfirmed', row.analysis_unconfirmed || undefined], ['child_failed', row.child_failed || undefined],
      ['blocker_parked', row.blocker_parked || undefined], ['cell', row.cell || undefined],
    ]));
    const base = marshal(api.WorkItemSummary, row);
    return new GoRawJSON(marks === '{}' ? base : base.slice(0, -1) + ',' + marks.slice(1));
  });
  const lanes = missing?.map(row => new OrderedObject([
    ['id', row.id], ['slug', row.slug || undefined], ['bundle', row.bundle], ['code', row.code],
  ]));
  return encodeDocument(new OrderedObject([
    ['items', summary || rows.length ? rows : null], ['total', rows.length], ['lanes_missing', lanes?.length ? lanes : undefined],
  ]));
}

/**
 * queueMerged: queue without --project over a non-empty mapping — one
 * presentation of every mapped project's list (PROJECT column; --json one
 * merged items array with lanes_missing, the queued items whose lane is
 * outside their workspace's lane set).
 */
async function queueMerged(cli: CliContext, m: Plan, input: QueueInput): Promise<void> {
  const facts = cliFacts(cli);
  const items = await queueItems(await cli.opContext(), m, input, facts);
  if (cli.json) {
    out(cli, queueDoc(items, await queueMissingLanes(facts, m, items), input.summary === true));
    return;
  }
  cli.stdout.write(`${items.length} work item(s)\n`);
  renderWITable(cli.stdout, items);
  await renderMissingLanes(cli, facts, m, items);
}

/**
 * queueAcrossCells: queue without --project in a directory several Cells
 * map — each Cell's merged list through its own connection, in Cell order,
 * each row naming its Cell (CELL column, `cell` in --json). A Cell with an
 * empty mapping contributes nothing; a Cell's failure fails the verb.
 */
async function queueAcrossCells(cli: CliContext, cells: readonly string[], input: QueueInput): Promise<void> {
  const items: WIView[] = [];
  const missing: LaneMissing[] = [];
  for (const profile of cells) {
    const cctx = cli.forCell(profile);
    let m: Plan;
    try {
      ({ plan: m } = await cctx.routedCellMapping());
    } catch (e) {
      throw new WrappedError(`queue: Cell ${profile}: `, e);
    }
    if (m.isEmpty()) continue;
    const facts = cliFacts(cctx);
    let got: WIView[];
    try {
      got = await queueItems(await cctx.opContext(), m, input, facts);
    } catch (e) {
      throw new WrappedError(`queue: Cell ${profile}: `, e);
    }
    for (const it of got) it.cell = profile;
    items.push(...got);
    missing.push(...((await queueMissingLanes(facts, m, got)) ?? []));
  }
  if (cli.json) {
    out(cli, queueDoc(items, missing.length > 0 ? missing : null, input.summary === true));
    return;
  }
  cli.stdout.write(`${items.length} work item(s) across Cells ${cells.join(', ')}\n`);
  renderWITable(cli.stdout, items);
  if (missing.length > 0) cli.stdout.write(`\n${missingLanesText(missing)}\n`);
}

// ---------------------------------------------------------------------------
// cancel
// ---------------------------------------------------------------------------

const cancelVerb: Verb = {
  usage: 'pf cancel <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length !== 1) throw new Error('cancel: expected exactly one work item id');
    cli.bindRef(args[0]!); // a <project>#<seq> names its Cell in a shared directory (polyforge#291)
    const raw = await stationClient(await cli.engine())(socket.postJobsCancel, { params: { wi: args[0]! } });
    finishRead(cli, raw, source => decode(api.WorkItem, source), (wi) => cli.stdout.write(`cancelled ${wi.slug ?? ''} (status ${wi.status ?? ''})\n`));
  },
};

// ---------------------------------------------------------------------------
// recall
// ---------------------------------------------------------------------------

const recallVerb: Verb = {
  usage: 'pf recall --project P <query> [--any] [--type T] [--tags a,b] [--limit N] [--writer-kind session|step]\n' +
    '       pf recall --project P [--after CURSOR] [--sort updated|created] [--type T] [--tags a,b] [--limit N] [--writer-kind session|step]',
  setup(fs) {
    fs.string('project', '', 'project name (required; a bound Cell validates it against its [workspace] mapping, an unbound Cell leaves it to aihub)');
    fs.string('q', '', 'query text (alternative to the positional argument); none = browse mode');
    fs.string('type', '', 'memory type filter: exact (experience.debug), prefix (experience.*), or * (all types)');
    fs.string('tags', '', 'comma-separated tags');
    fs.int('limit', 20, 'max results / browse page size (1..200; default 20)');
    fs.bool('any', false, 'ranked any-term match (memories sharing ANY of the query\'s words, best first) instead of the default every-word match; for long queries');
    // no default for --sort: aihub refuses sort on a keyword search (MEM-400)
    fs.string('after', '', 'browse mode: continue after a previous page\'s next cursor');
    fs.string('sort', '', 'browse mode: updated (aihub\'s default) or created, both descending');
    fs.string('writer-kind', '', 'writer filter: session or step (memories the daemon stamped as a session or a step dispatch)');
  },
  async run(cli, fs, args) {
    const q = str(fs, 'q') !== '' ? str(fs, 'q') : args.join(' ');
    const project = str(fs, 'project');
    const input = {
      project, q, any: bool(fs, 'any'), type: str(fs, 'type'), tags: str(fs, 'tags'), limit: int(fs, 'limit'),
      after: str(fs, 'after'), sort: str(fs, 'sort'), writerKind: str(fs, 'writer-kind'),
    };
    // local checks ahead of any config resolution or wire call
    const { browse } = recallCheck(input, cli.task !== '');
    if (project === '') throw await projectRequired(cli, 'recall', recallProjectRequired());
    try {
      await checkPlacementProject(cli, 'recall', project);
    } catch (e) {
      if (cli.task === '') throw e;
    }
    const raw = await recall(await cli.opContext(), input);
    if (browse) {
      finishRead(cli, raw, memoryHits, (p) => renderMemoryPage(cli.stdout, p));
      return;
    }
    finishRead(cli, raw, memoryHits, (l) => {
      const items = l.items ?? [];
      cli.stdout.write(`${items.length} hit(s)\n`);
      renderMemories(cli.stdout, items);
    });
  },
};

// ---------------------------------------------------------------------------
// remember
// ---------------------------------------------------------------------------

const rememberVerb: Verb = {
  usage: 'pf remember --project P --type T [--title S] [--visibility V] [--tags a,b] ' +
    '[--work-item ID] [--related id,...] [--idempotency-key K] <content | - (stdin) | @file>',
  setup(fs) {
    fs.string('project', '', 'project name (required; a bound Cell validates it against its [workspace] mapping, an unbound Cell leaves it to aihub)');
    fs.string('type', '', 'memory type (required, e.g. experience.debug, fact.note)');
    fs.string('title', '', 'memory title');
    fs.string('visibility', 'project', 'admin|private|project|team|public');
    fs.string('tags', '', 'comma-separated tags');
    fs.string('work-item', '', 'attributing work item id or <project>#<seq> slug (optional)');
    fs.string('related', '', 'comma-separated ids of related memories (mem_…); stored as given — aihub does not check them');
    fs.string('idempotency-key', '', 'retry key: the same key (same author and project) answers the original memory and writes nothing; once that memory is redacted it answers MEM-404');
  },
  async run(cli, fs, args) {
    const type = str(fs, 'type');
    rememberCheck({ type, related: str(fs, 'related') });
    const project = str(fs, 'project');
    if (project === '') throw await projectRequired(cli, 'remember', rememberProjectRequired());
    await checkPlacementProject(cli, 'remember', project);
    // the content: positional text, '-' for stdin, '@file' for a file
    let content: string;
    if (args.length === 1 && args[0] === '-') {
      content = cli.stdin.readAll().toString('utf8');
    } else if (args.length === 1 && args[0]!.startsWith('@')) {
      const path = args[0]!.slice(1);
      try {
        content = readFileSync(isAbsolute(path) ? path : join(cli.cwd, path)).toString('utf8');
      } catch (e) {
        // Go os.ReadFile: a directory opens and fails on read
        const code = (e as NodeJS.ErrnoException).code;
        throw new Error(code === 'EISDIR' ? `read ${path}: is a directory` : `open ${path}: ${errnoText(code)}`, { cause: e });
      }
    } else if (args.length >= 1) {
      content = args.join(' ');
    } else {
      throw new Error('remember: content is required (positional, \'-\' for stdin or \'@file\')');
    }
    const raw = await remember(await cli.opContext(), {
      project, type, content, title: str(fs, 'title'), visibility: str(fs, 'visibility'), tags: str(fs, 'tags'),
      workItem: str(fs, 'work-item'), related: str(fs, 'related'), idempotencyKey: str(fs, 'idempotency-key'),
    });
    finishRead(cli, raw, source => decode(api.Memory, source), (m) => {
      if ((m.id ?? '') !== '') cli.stdout.write(`stored ${m.id} (type ${m.type ?? ''}, visibility ${m.visibility ?? ''})\n`);
    });
  },
};

// ---------------------------------------------------------------------------
// memory show / redact
// ---------------------------------------------------------------------------

const memoryVerb: Verb = {
  usage: 'pf memory show <id> [--max-bytes N]\n       pf memory redact <id>',
  setup() {},
  async run(cli, _fs, args) {
    if (args.length === 0) throw new Error('memory: expected show or redact (see `pf help memory`)');
    const [sub, ...rest] = args;
    switch (sub) {
      case 'show':
        return memoryShowWith(cli, 'memory show', rest, async (id) => readMemory(await cli.opContext(), id));
      case 'redact': {
        // a task agent's guard admits `memory` for show; redact is refused here, before any request
        if (cli.task !== '') throw redactRefusal(cli.env.PF_TASK_ID ?? '');
        const ids = parseCommandArgs(new FlagSet('pf memory redact', cli.stderr), rest);
        if (ids.length !== 1) throw new Error('memory redact: expected exactly one memory id');
        const raw = await memoryRedact(await cli.opContext(), { id: ids[0]! });
        finishLine(cli, raw, `redacted ${ids[0]}\n`);
        return;
      }
      default:
        throw new Error(`memory: unknown action ${diagnosticString(sub!)}`);
    }
  },
};

/** The verbs of this module, by name (C0 interface.md §1.2). */
export const verbs: Record<string, Verb> = {
  queue: queueVerb,
  cancel: cancelVerb,
  recall: recallVerb,
  remember: rememberVerb,
  memory: memoryVerb,
};
