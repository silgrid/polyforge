import { api, decode, go, type GoType } from '@polyforge/contract/host';
import { errorText } from '@polyforge/kernel';
import type { AihubClient } from '@polyforge/hub';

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
