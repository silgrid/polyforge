// transcript.ts — the `--transcript` page's human rendering (polyforge#286 dev.29 C6; Go:
// internal/polyforge/watcher/render.go): one line per entry — seq, time, role/kind, the tool,
// the first line of its text or input — and the cursor of the next page. What the watch verb
// and the butler preview share; moved from the pf CLI with the preview's source (polyforge#572 T2D).

import { protocol, trimSpace } from '@polyforge/contract/host';

/** protocol.TranscriptKindToolCall */
const TranscriptKindToolCall = 'tool_call';

/** One rendered entry's text bound (code points). */
const transcriptLineMax = 160;

const same = (a: number | bigint | undefined, b: number | bigint | undefined): boolean => BigInt(a ?? 0) === BigInt(b ?? 0);

/**
 * renderTranscript: the selection, then one line per entry — seq, time,
 * role/kind, the tool, the first line of its text or input — and the
 * cursor of the next page.
 */
export function renderTranscript(wi: string, ans: protocol.TranscriptAnswer): string {
  const name = (ans.slug ?? '') !== '' ? ans.slug! : (ans.work_item ?? '');
  const dispatches = ans.dispatches ?? [];
  if (dispatches.length === 0) return `transcript: ${name} — no step has run in its capsule on this machine\n`;
  const sel = ans.selection ?? ({ spawns: null } as protocol.TranscriptSelection);
  const spawns = (sel.spawns ?? []).map((n) => {
    let label = `#${n}`;
    for (const d of dispatches) {
      if (same(d.spawn, n) && d.running) label += ' (running)';
      if (same(d.spawn, n) && d.missing) label += ' (no transcript)';
    }
    return label;
  });
  const round = BigInt(sel.round ?? 0) > 0n ? String(sel.round) : '-';
  let b = `transcript: ${name} — step ${sel.step ?? ''}, round ${round}, dispatch ${spawns.join(', ')}; entries ${ans.total ?? 0}\n`;
  for (const e of ans.entries ?? []) {
    let kind = `${e.role ?? ''}/${e.kind ?? ''}`;
    if ((e.tool ?? '') !== '') kind += ' ' + e.tool;
    if (e.is_error) kind += ' (error)';
    let body = trimSpace((e.kind === TranscriptKindToolCall ? e.input : e.text) ?? '');
    const nl = body.indexOf('\n');
    if (nl >= 0) body = body.slice(0, nl) + ' …';
    const r = [...body];
    if (r.length > transcriptLineMax) body = r.slice(0, transcriptLineMax).join('') + '…';
    else if (e.truncated && !body.endsWith('…')) body += '…';
    b += `${String(e.seq ?? 0).padStart(5)} ${e.at ?? ''} ${kind}: ${body}\n`;
  }
  if (ans.more) {
    let pick = `--spawn ${sel.spawn ?? 0}`;
    if (same(sel.spawn, 0)) {
      pick = '--step ' + (sel.step ?? '');
      if (BigInt(sel.round ?? 0) > 0n) pick += ` --round ${sel.round}`;
    }
    b += `more: pf watch '${wi}' --transcript ${pick} --after ${ans.next_after ?? 0}\n`;
  }
  return b;
}
