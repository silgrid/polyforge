import { importMemories } from '@polyforge/workitem';
import { api, decode, marshal, type GoType } from '@polyforge/contract/host';
import { asPfError, PfError } from '@polyforge/kernel';
import type { FollowupFilter } from '@polyforge/hub';
import type { CliContext } from '../../kernel/context.ts';
import { parseCommandArgs, subFlags, type Writer } from '../../kernel/flag.ts';
import { emit, orDash, printTable, truncate } from '../../render/index.ts';
import { readValueOrStdin } from '../../shared/input.ts';

/** The AIHub's own text for a ledger route it lacks (the router's plain-text 404). */
function ledgerAbsent(what: string, e: unknown): unknown {
  const ae = asPfError(e);
  if (ae !== null && ae.code === 'HTTP-404' && !ae.detail.startsWith('{')) {
    return new PfError(ae.code, `${what}: this AIHub has no follow-up ledger (its route answered 404: it predates it) — upgrade the AIHub`, undefined, { cause: e });
  }
  return e;
}

async function guarded<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw ledgerAbsent(what, e);
  }
}

// ---------------------------------------------------------------------------
// the human face
// ---------------------------------------------------------------------------

/** The sources cell: the first reporting work item, and how many more. */
function sourcesCell(f: api.Followup): string {
  const s = f.sources ?? [];
  if (s.length === 0) return '-';
  return s.length === 1 ? s[0]!.slug : `${s[0]!.slug} +${s.length - 1}`;
}

/** renderFollowups: one page as a table, then the count and the next cursor. */
export function renderFollowups(w: Writer, page: api.FollowupsList): void {
  const items = page.followups ?? [];
  if (items.length === 0) {
    w.write('no follow-up\n');
    return;
  }
  printTable(
    w,
    ['ID', 'STATE', 'AREA', 'SEVERITY', 'SEEN', 'SOURCE', 'CLAIM', 'TITLE'],
    items.map((f) => [f.id, f.state, orDash(f.area ?? ''), f.severity, String(f.occurrences), sourcesCell(f), orDash(f.claim_slug ?? ''), truncate(f.title, 80)]),
  );
  w.write(`\n${items.length} of ${page.total}\n`);
  if ((page.next ?? '') !== '') w.write(`next: --after ${page.next}\n`);
}

/** renderFollowup: one item's record. */
export function renderFollowup(w: Writer, f: api.Followup): void {
  w.write(`${f.id}  ${f.state}  ${f.title}\n`);
  w.write(`  fingerprint ${f.fp}; area ${orDash(f.area ?? '')}; severity ${f.severity}; seen ${f.occurrences} time(s)\n`);
  for (const s of f.sources ?? []) w.write(`  source ${s.slug}${s.step ? ` (step ${s.step})` : ''}\n`);
  if (f.state === 'claimed') w.write(`  claimed by ${f.claim_slug}\n`);
  if (f.state === 'dismissed') w.write(`  dismissed: ${f.reason}\n`);
}

export const followupUsage =
  'pf file followup list --project P [--state unclaimed|claimed|dismissed|all] [--area A] [--source ID] [--limit N] [--after FU]\n' +
  'pf file followup add <id> --title T [--body TEXT] [--area A] [--severity S] [--note NOTE] [--recurs FU]\n' +
  'pf file followup claim <followup> --ticket <id>\n' +
  'pf file followup dismiss <followup> --reason TEXT\n' +
  'pf file followup import-memories --project P [--dry-run]';

async function runList(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file followup list');
  const project = f.string('project', '', 'the project (name or id)');
  const state = f.string('state', 'unclaimed', 'unclaimed, claimed, dismissed or all');
  const area = f.string('area', '', 'only this area');
  const source = f.string('source', '', 'only the items this work item reported');
  const limit = f.int('limit', 50, 'items per page (at most 200)');
  const after = f.string('after', '', 'the page after this item (a previous page\'s next)');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`file followup list: unexpected arguments [${rest.join(' ')}]`);
  if (project.value === '') throw new Error('file followup list: --project is required');
  cli.bindProject(project.value);
  const filter: FollowupFilter = { state: state.value, area: area.value, source: source.value, after: after.value, limit: limit.value };
  const ctx = await cli.opContext();
  const raw = await guarded('file followup list', () => ctx.hub.followupsRaw(project.value, filter));
  if (cli.json) {
    emit(cli, raw ?? Buffer.alloc(0));
    return;
  }
  renderFollowups(cli.stdout, decode(api.FollowupsList, (raw ?? Buffer.alloc(0)).toString('utf8')) ?? { followups: [], total: 0 });
}

function finishOne(cli: CliContext, f: api.Followup, t: GoType<unknown> = api.Followup as GoType<unknown>, v: unknown = f): void {
  if (cli.json) {
    emit(cli, Buffer.from(marshal(t, v), 'utf8'));
    return;
  }
  renderFollowup(cli.stdout, f);
}

async function runAdd(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file followup add');
  const title = f.string('title', '', 'the item, one line');
  const body = f.string('body', '', "more about it ('-' reads stdin, '@file' reads a file)");
  const area = f.string('area', '', 'the component or area it belongs to');
  const severity = f.string('severity', '', 'its source\'s own rating (default unrated)');
  const note = f.string('note', '', 'the run note it came from');
  const recurs = f.string('recurs', '', 'an existing item this one is the same as');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file followup add: expected exactly one work item id (the one that reported it)');
  cli.bindRef(rest[0]!);
  const req: api.FollowupAdd = { work_item: rest[0]!, title: title.value };
  if (body.value !== '') req.body = readValueOrStdin(cli, body.value);
  if (area.value !== '') req.area = area.value;
  if (severity.value !== '') req.severity = severity.value;
  if (note.value !== '') req.note_id = note.value;
  if (recurs.value !== '') req.recurs = recurs.value;
  const ctx = await cli.opContext();
  const out = await guarded('file followup add', () => ctx.hub.addFollowup(req));
  if (!cli.json) cli.stdout.write(out.created ? 'added\n' : out.linked ? 'already in the ledger: added this work item as a source\n' : 'already reported by this work item\n');
  finishOne(cli, out.followup, api.FollowupAddResult as GoType<unknown>, out);
}

async function runClaim(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file followup claim');
  const ticket = f.string('ticket', '', 'the work item taking it');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file followup claim: expected exactly one follow-up id');
  if (ticket.value === '') throw new Error('file followup claim: --ticket is required');
  cli.bindRef(ticket.value);
  const ctx = await cli.opContext();
  finishOne(cli, await guarded('file followup claim', () => ctx.hub.claimFollowup(rest[0]!, ticket.value)));
}

async function runDismiss(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file followup dismiss');
  const reason = f.string('reason', '', 'why it will not be done');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 1) throw new Error('file followup dismiss: expected exactly one follow-up id');
  if (reason.value === '') throw new Error('file followup dismiss: --reason is required');
  const ctx = await cli.opContext();
  finishOne(cli, await guarded('file followup dismiss', () => ctx.hub.dismissFollowup(rest[0]!, reason.value)));
}

async function runImport(cli: CliContext, args: string[]): Promise<void> {
  const f = subFlags(cli, 'file followup import-memories');
  const project = f.string('project', '', 'the project (name or id)');
  const dry = f.bool('dry-run', false, 'read and count only');
  const rest = parseCommandArgs(f, args);
  if (rest.length !== 0) throw new Error(`file followup import-memories: unexpected arguments [${rest.join(' ')}]`);
  if (project.value === '') throw new Error('file followup import-memories: --project is required');
  cli.bindProject(project.value);
  const ctx = await cli.opContext();
  const rep = await guarded('file followup import-memories', () => importMemories(ctx.hub, project.value, dry.value));
  if (cli.json) {
    cli.stdout.write(JSON.stringify(rep) + '\n');
  } else {
    const verb = dry.value ? 'would import' : 'imported';
    cli.stdout.write(`${verb} ${rep.ledgers} ledger(s), ${rep.items} item(s): ${rep.created} new, ${rep.sources} source(s) added, ${rep.claimed} claim(s), ${rep.dismissed} dismissal(s)\n`);
  }
  for (const line of rep.failures) cli.stderr.write(`not imported: ${line}\n`);
  if (rep.failures.length > 0) throw new Error(`file followup import-memories: ${rep.failures.length} row(s) not imported (named above); fix them and run it again — what was imported stays`);
}

/** `pf file followup <action>`. */
export async function runFollowup(cli: CliContext, args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  switch (sub) {
    case 'list':
      return runList(cli, rest);
    case 'add':
      return runAdd(cli, rest);
    case 'claim':
      return runClaim(cli, rest);
    case 'dismiss':
      return runDismiss(cli, rest);
    case 'import-memories':
      return runImport(cli, rest);
    default:
      throw new Error('file followup: expected list|add|claim|dismiss|import-memories (see `pf help file`)');
  }
}
