// followup.ts — `pf file followup`: the follow-up ledger (api/followups.go). The ops talk only to the OpContext's AIHub
// client; the verb parses, calls them and renders. import-memories copies the memory ledger the session procedure kept
// before the ledger was a table — one `follow-up ledger: <source>` doc.track memory per delivery, the newest record of
// a title its state — into the table, once per project; it goes with the v0.3.0 release.
//
// Reach: a data-plane verb — refused inside a workflow step or a task agent (stepctx, before any request), and the
// station's /aihub proxy refuses a step or task token; a step reports through `pf step followup` instead.

import { api, decode, go, marshal, type GoType } from '../../../../contract/index.ts';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import type { AihubClient, FollowupFilter } from '@polyforge/hub';
import type { CliContext } from '../../../../../apps/pf/src/kernel/context.ts';
import { parseCommandArgs, subFlags, type Writer } from '../../../../../apps/pf/src/kernel/flag.ts';
import { emit, orDash, printTable, truncate } from '../../../../../apps/pf/src/render/index.ts';
import { readValueOrStdin } from '../../../../../apps/pf/src/shared/input.ts';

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

// ---------------------------------------------------------------------------
// the memory ledger import
// ---------------------------------------------------------------------------

/** One row of a memory ledger: an owning row has a state; a pointer row names the owning ledger's memory. */
export interface LedgerRow {
  fp: string;
  item: string;
  severity: string;
  state: string;
  claim: string;
  note: string;
}

/** parseLedger: the `source:` line's work item and the table rows of one ledger body. */
export function parseLedger(body: string): { source: string; rows: LedgerRow[] } {
  let source = '';
  const rows: LedgerRow[] = [];
  for (const line of body.split('\n')) {
    const t = line.trim();
    const m = /^source:\s*([^\s·]+)/.exec(t);
    if (m !== null && source === '') {
      source = m[1]!;
      continue;
    }
    if (!t.startsWith('|') || !t.endsWith('|')) continue;
    const cells = t.slice(1, -1).split('|').map((c) => c.trim());
    if (cells.length !== 6 || cells[0] === 'fp' || /^-+$/.test(cells[0]!)) continue;
    const [fp, item, severity, state, claim, note] = cells as [string, string, string, string, string, string];
    if (item === '') continue;
    rows.push({ fp, item, severity, state, claim, note });
  }
  return { source, rows };
}

const LedgerTitlePrefix = 'follow-up ledger: ';

/** AIHub's bound of a follow-up title (api.FollowupTitleMaxBytes). */
const TitleMaxBytes = 200;

interface LedgerMemory {
  id: string;
  title: string;
  updated_at: string;
}
const BrowsePage: GoType<{ items?: { id?: string; title?: string | null; updated_at?: string }[] | null; next_cursor?: string }> = go.struct(
  'cli.followupBrowse',
  () => [
    go.field('items', go.slice(go.struct('cli.followupBrowseItem', () => [go.field('id', go.string), go.field('title', go.ptr(go.string)), go.field('updated_at', go.string)]))),
    go.field('next_cursor', go.string, 'omitempty'),
  ],
);

/** The newest record of every ledger title of the project (memory id → title). */
async function ledgerMemories(hub: AihubClient, project: string): Promise<LedgerMemory[]> {
  const newest = new Map<string, LedgerMemory>();
  let after = '';
  for (;;) {
    const raw = await hub.searchMemories({ project, type: 'doc.track', tags: ['followup'], sort: 'updated', limit: 200, after });
    const page = decode(BrowsePage, (raw ?? Buffer.alloc(0)).toString('utf8')) ?? {};
    for (const it of page.items ?? []) {
      const title = it.title ?? '';
      if (!title.startsWith(LedgerTitlePrefix) || !it.id) continue;
      const cur = newest.get(title);
      if (cur === undefined || (it.updated_at ?? '') > cur.updated_at) newest.set(title, { id: it.id, title, updated_at: it.updated_at ?? '' });
    }
    after = page.next_cursor ?? '';
    if (after === '') break;
  }
  return [...newest.values()].sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
}

/** The first FollowupTitleMaxBytes bytes of text, cut at a character boundary. */
function cutTitle(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim();
  let out = '';
  for (const ch of one) {
    if (Buffer.byteLength(out + ch, 'utf8') > TitleMaxBytes) break;
    out += ch;
  }
  return out;
}

/** What one import did. */
export interface ImportReport {
  ledgers: number;
  items: number;
  created: number;
  sources: number;
  claimed: number;
  dismissed: number;
  failures: string[];
}

/**
 * importMemories: every ledger memory of the project into the table. Owning rows first (their state, claim and
 * dismissal), then pointer rows as one more source of the item they point to. Each write is idempotent, so a second
 * run adds nothing; a row that cannot be written is named in failures and the rest go on.
 */
export async function importMemories(hub: AihubClient, project: string, dryRun: boolean): Promise<ImportReport> {
  const rep: ImportReport = { ledgers: 0, items: 0, created: 0, sources: 0, claimed: 0, dismissed: 0, failures: [] };
  const ledgers: { mem: LedgerMemory; source: string; rows: LedgerRow[] }[] = [];
  for (const mem of await ledgerMemories(hub, project)) {
    const body = (await hub.getMemoryContent(mem.id)).toString('utf8');
    const parsed = parseLedger(body);
    const source = parsed.source || mem.title.slice(LedgerTitlePrefix.length).trim();
    ledgers.push({ mem, source, rows: parsed.rows });
  }
  rep.ledgers = ledgers.length;
  const byFP = new Map<string, string>();
  const owning = ledgers.flatMap((l) => l.rows.filter((r) => r.state !== '').map((r) => ({ l, r })));
  const pointers = ledgers.flatMap((l) => l.rows.filter((r) => r.state === '').map((r) => ({ l, r })));
  rep.items = owning.length;
  if (dryRun) {
    rep.sources = owning.length + pointers.length;
    return rep;
  }
  const report = async (source: string, r: LedgerRow, recurs: string): Promise<api.FollowupAddResult> => {
    const title = cutTitle(r.item);
    const req: api.FollowupAdd = { work_item: source, title, severity: r.severity || 'unrated' };
    if (title !== r.item) req.body = r.item;
    if (recurs !== '') req.recurs = recurs;
    return hub.addFollowup(req);
  };
  for (const { l, r } of owning) {
    const where = `${l.mem.title} (${l.mem.id}) row ${r.fp || r.item}`;
    try {
      const out = await report(l.source, r, '');
      if (out.created) rep.created++;
      if (out.linked) rep.sources++;
      if (r.fp !== '') byFP.set(r.fp, out.followup.id);
      if (r.state === 'claimed' && r.claim !== '' && out.followup.state !== 'claimed') {
        await hub.claimFollowup(out.followup.id, r.claim);
        rep.claimed++;
      } else if (r.state === 'dismissed' && out.followup.state !== 'dismissed') {
        await hub.dismissFollowup(out.followup.id, r.note || 'no reason given');
        rep.dismissed++;
      }
    } catch (e) {
      rep.failures.push(`${where}: ${errorText(e)}`);
    }
  }
  for (const { l, r } of pointers) {
    const where = `${l.mem.title} (${l.mem.id}) pointer ${r.fp || r.item}`;
    try {
      const out = await report(l.source, r, byFP.get(r.fp) ?? '');
      if (out.created) rep.created++;
      if (out.linked) rep.sources++;
    } catch (e) {
      rep.failures.push(`${where}: ${errorText(e)}`);
    }
  }
  return rep;
}

// ---------------------------------------------------------------------------
// the verb's actions
// ---------------------------------------------------------------------------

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
