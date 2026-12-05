// Go: internal/polyforge/driver/autoanswer.go — the daemon's standing authorization for a low-star question card
// (polyforge#239, owner ruling 2026-11-23; polyforge#286 dev.29 D2d): when every row of a STRICT four-column
// question table is graded ★ or ★★, nobody answered it before T0+timeout, and no protected stop owns the step, the
// daemon appends one reply of its own (capsule.AutoAnswerBy, never the owner's) adopting each row's recommended
// option verbatim. This file owns the card parser, the reply text, the protected-stop decision and the commit.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { capsule } from '@polyforge/pf-core';
import { gotext } from '@polyforge/pf-core/config';
import { decode } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { DefaultAskAutoReplyTimeout } from '../../supervise/index.ts';
import { emit, limits, now, stamp, type DriverCore } from '../state/index.ts';
import { errText, goDurationString } from './internal.ts';

/** Go: strings.TrimSpace. */
const trim = (s: string): string => gotext.trimSpace(s);

/** int64 equality of two int fields (absent = 0). */
function sameInt(a: capsule.GoInt | undefined, b: capsule.GoInt): boolean {
  return BigInt(a ?? 0) === BigInt(b);
}

/** The date of the owner ruling the automatic reply rests on (written into the reply). */
export const autoAnswerAuthorizationDate = '2026-11-23';

/** The one header the template teaches; the card must carry it cell for cell. */
export const autoAnswerCardHeader: readonly string[] = ['问题', '推荐选项', '理由', '重点关注程度'];

/**
 * Go: parseAutoAnswerCard — the recommended option of every row of text's one strict four-column question table,
 * or null when the card is not exactly that shape (all or nothing).
 */
export function parseAutoAnswerCard(text: string): string[] | null {
  text = text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  // One table block: consecutive lines that start with `|`. A fenced block is skipped whole — a table inside it is
  // no table — and any second block refuses the card.
  const tables: string[][] = [];
  let cur: string[] = [];
  let fence = '';
  const flush = (): void => {
    if (cur.length > 0) {
      tables.push(cur);
      cur = [];
    }
  };
  for (const raw of text.split('\n')) {
    const t = trim(raw);
    if (fence !== '') {
      if (t.startsWith(fence)) fence = '';
      continue;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) {
      flush();
      fence = t.slice(0, 3);
      continue;
    }
    if (t.startsWith('|')) {
      cur.push(raw);
      continue;
    }
    flush();
  }
  flush();
  if (tables.length !== 1) return null;
  const rows = tables[0]!;
  if (rows.length < 3) return null; // header + separator + at least one data row
  const header = splitAutoAnswerRow(rows[0]!);
  if (header === null || header.length !== autoAnswerCardHeader.length) return null;
  for (let i = 0; i < header.length; i++) {
    if (trim(header[i]!) !== autoAnswerCardHeader[i]) return null;
  }
  const sep = splitAutoAnswerRow(rows[1]!);
  if (sep === null || sep.length !== autoAnswerCardHeader.length) return null;
  for (const c of sep) {
    if (!isAutoAnswerSeparator(c)) return null;
  }
  const recommendations: string[] = [];
  for (const raw of rows.slice(2)) {
    const cells = splitAutoAnswerRow(raw);
    if (cells === null || cells.length !== autoAnswerCardHeader.length) return null;
    for (const c of cells) {
      if (trim(c) === '') return null;
    }
    const star = trim(cells[3]!);
    if (star !== '★' && star !== '★★') return null;
    recommendations.push(trim(cells[1]!));
  }
  return recommendations.length === 0 ? null : recommendations;
}

/**
 * Go: splitAutoAnswerRow — one `|`-delimited table line split into its cells, honouring `\|` and inline-code spans;
 * null when the line is no table row.
 */
export function splitAutoAnswerRow(line: string): string[] | null {
  let s = trim(line);
  if (!s.startsWith('|')) return null;
  s = s.slice(1);
  const cells: string[] = [];
  let b = '';
  let code = false;
  let escaped = false;
  for (const c of s) {
    if (escaped) {
      b += c === '|' ? '|' : '\\' + c;
      escaped = false;
      continue;
    }
    switch (c) {
      case '\\':
        escaped = true;
        break;
      case '`':
        code = !code;
        b += c;
        break;
      case '|':
        if (code) {
          b += c;
          break;
        }
        cells.push(b);
        b = '';
        break;
      default:
        b += c;
    }
  }
  if (escaped) b += '\\';
  if (b.length > 0) cells.push(b);
  return cells;
}

/** Go: isAutoAnswerSeparator — c is a Markdown table's delimiter cell (at least three dashes, optional colons). */
export function isAutoAnswerSeparator(c: string): boolean {
  c = trim(c);
  if (c.startsWith(':')) c = c.slice(1);
  if (c.endsWith(':')) c = c.slice(0, -1);
  return c.length >= 3 && /^-+$/.test(c);
}

/**
 * Go: autoAnswerReplyText — the reply for a card whose recommendations were adopted after elapsedMs (the REAL wait,
 * truncated to the second, as Go's Duration text) and one numbered line per recommendation.
 */
export function autoAnswerReplyText(recommendations: readonly string[], elapsedMs: number): string {
  let b = `自动：按推荐（超时 ${goDurationString(truncSecondMs(elapsedMs))}，owner ${autoAnswerAuthorizationDate} 授权）`;
  recommendations.forEach((rec, i) => {
    b += `\n${i + 1}. ${rec}`;
  });
  return b;
}

/**
 * Go: autoAnswerProtectedStop — whether the card keeps waiting for the owner: a lane this build cannot verify, a
 * protected stop (a gate or `protected_stop`), or a plan-confirmation ticket.
 */
export function autoAnswerProtectedStop(isProtected: boolean, verifiable: boolean, content: string): boolean {
  if (!verifiable) return true; // a lane this build cannot verify keeps every stop human
  if (isProtected) return true;
  return autoAnswerConfirmPlan(content);
}

/** Go: autoAnswerConfirmPlan — the ticket carries the `confirm_plan: true` marker anywhere (fail-safe match). */
export function autoAnswerConfirmPlan(content: string): boolean {
  return autoAnswerConfirmPlanLine.test(content);
}

/**
 * The ticket's `confirm_plan: true` marker, matched anywhere regardless of case, surrounding backticks/quotes or a
 * trailing explanation. Go's RE2 `\s` is the ASCII space class and `\b` an ASCII word boundary; `(?i)` folds no
 * non-ASCII letter onto these ASCII words, so the JS flag `i` is the same.
 */
const autoAnswerConfirmPlanLine = /confirm_plan[\t\n\f\r ]*[:：=][\t\n\f\r ]*[`'"\t\n\f\r ]*true\b/i;

/** elapsed.Truncate(time.Second) for a millisecond count (toward zero). */
function truncSecondMs(ms: number): number {
  return Math.trunc(ms / 1000) * 1000;
}

/**
 * EvAutoAnswered is the driver event of an automatic reply: `{step, spawn_n, ask_at, question_id, at, by, elapsed,
 * timeout, recommendations}` — machine fields only.
 */
export const EvAutoAnswered = 'auto_answered';

/** Go: autoAnswerSettings — the Cell's switch and timeout (ms) as the current supervision defaults hold them. */
export function autoAnswerSettings(d: DriverCore): [enabled: boolean, timeoutMs: number] {
  const lim = limits(d);
  const enabled = lim.askAutoReplyEnabled === null || lim.askAutoReplyEnabled === undefined || lim.askAutoReplyEnabled;
  let timeoutMs = lim.askAutoReplyTimeoutMs ?? 0;
  if (timeoutMs <= 0) timeoutMs = DefaultAskAutoReplyTimeout;
  return [enabled, timeoutMs];
}

/**
 * Go: recordAwaitingStart — appends the daemon-only awaiting line (T0) of (stepID, n)'s ask when the live dispatch
 * first observes it, under d.askWriteMu; a restart never moves T0. Failures are reported on stderr; never rejects.
 */
export async function recordAwaitingStart(d: DriverCore, stepID: string, n: number, ask: capsule.AskLine | null): Promise<void> {
  if (d.wi.capsuleDir === '' || ask === null) return;
  const askAt = ask.at ?? '';
  await d.askWriteMu.run(async () => {
    let lines: capsule.AskLine[];
    try {
      lines = await capsule.readAsks(d.wi.capsuleDir);
    } catch {
      return;
    }
    for (const l of lines) {
      if (l.kind === capsule.AskKindAwaiting && (l.step ?? '') === stepID && sameInt(l.spawn, n) && (l.ask_at ?? '') === askAt) {
        return; // a restart never moves T0
      }
    }
    try {
      await capsule.appendAsk(d.wi.capsuleDir, { at: stamp(d), step: stepID, spawn: n, kind: capsule.AskKindAwaiting, ask_at: askAt });
    } catch (err) {
      process.stderr.write(`driver: ${d.wi.id}: awaiting line not appended (no automatic reply for ask ${askAt}): ${errText(err)}\n`);
    }
  });
}

/**
 * Go: autoAnswer — commits the automatic reply for ask when the card is safe, the wait is due and no one answered
 * first (one serialized read-check-append under d.askWriteMu with the owner's relay). Then crash point
 * `driver.autoanswer.reply:<step>` and the auto_answered event. Resolves true when the reply was appended.
 */
export async function autoAnswer(d: DriverCore, ask: capsule.AskLine | null): Promise<boolean> {
  if (ask === null || ask.kind !== capsule.AskKindAsk || d.wi.capsuleDir === '') return false;
  if (d.cfg.autoAnswerChecked) d.cfg.autoAnswerChecked();
  const step = ask.step ?? '';
  const spawn = ask.spawn ?? 0;
  const askAt = ask.at ?? '';
  if (await autoAnswerProtected(d, step)) return false;
  const [enabled, timeoutMs] = autoAnswerSettings(d);
  if (!enabled) return false;
  const nowNs = BigInt(now(d).getTime()) * 1_000_000n;
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(d.wi.capsuleDir);
  } catch {
    return false;
  }
  const t0 = capsule.awaitingSince(lines, step, spawn, askAt, nowNs);
  if (t0 === null || nowNs < t0 + BigInt(Math.trunc(timeoutMs)) * 1_000_000n) return false;
  const recommendations = parseAutoAnswerCard(ask.text ?? '');
  if (recommendations === null) return false;
  const elapsedMs = Number((nowNs - t0) / 1_000_000n);
  // The commit is one serialized read-check-append against the owner's relay: whoever appends first wins, and the
  // loser writes nothing extra.
  return d.askWriteMu.run(async () => {
    let again: capsule.AskLine[];
    try {
      again = await capsule.readAsks(d.wi.capsuleDir);
    } catch {
      return false;
    }
    const open = capsule.openAsk(again, step, spawn);
    if (open === null || open.at !== askAt) return false;
    if (capsule.awaitingSince(again, step, spawn, askAt, nowNs) === null) return false;
    // Test seam: inside the serialized section, after the re-read and before the append.
    if (d.cfg.autoAnswerBeforeCommit) d.cfg.autoAnswerBeforeCommit();
    const reply: capsule.AskLine = {
      at: capsule.formatRFC3339NanoUTC(nowNs),
      step,
      spawn,
      kind: capsule.AskKindReply,
      ask_at: askAt,
      text: autoAnswerReplyText(recommendations, elapsedMs),
      by: capsule.AutoAnswerBy,
    };
    try {
      await capsule.appendAsk(d.wi.capsuleDir, reply);
    } catch (err) {
      process.stderr.write(`driver: ${d.wi.id}: automatic reply not appended (the question keeps waiting): ${errText(err)}\n`);
      return false;
    }
    crashAt('driver.autoanswer.reply:' + step);
    await emit(d, EvAutoAnswered, autoAnswerEventBody(reply, Number(spawn), elapsedMs, timeoutMs, recommendations));
    return true;
  });
}

/** Go: autoAnswerEventBody — the auto_answered event body of one automatic reply. */
export function autoAnswerEventBody(
  reply: capsule.AskLine,
  spawn: number,
  elapsedMs: number,
  timeoutMs: number,
  recommendations: readonly string[] | null,
): Record<string, unknown> {
  return {
    step: reply.step ?? '',
    spawn_n: spawn,
    ask_at: reply.ask_at ?? '',
    question_id: reply.ask_at ?? '',
    at: reply.at ?? '',
    by: capsule.AutoAnswerBy,
    elapsed: goDurationString(truncSecondMs(elapsedMs)),
    timeout: goDurationString(timeoutMs),
    recommendations: recommendations === null ? null : [...recommendations],
  };
}

/**
 * Go: replayAutoAnswerAudit — re-emits the auto_answered event of every automatic reply in the record (a restart
 * rebuilds what a crash after the append lost); the reply itself is never appended again. Never rejects.
 */
export async function replayAutoAnswerAudit(d: DriverCore): Promise<void> {
  if (d.wi.capsuleDir === '') return;
  let lines: capsule.AskLine[];
  try {
    lines = await capsule.readAsks(d.wi.capsuleDir);
  } catch {
    return;
  }
  for (const l of lines) {
    if (l.kind !== capsule.AskKindReply || l.by !== capsule.AutoAnswerBy || !l.ask_at) continue;
    const [elapsedMs, , recommendations] = autoAnswerReplyFacts(lines, l);
    await emit(d, EvAutoAnswered, autoAnswerEventBody(l, Number(l.spawn ?? 0), elapsedMs, DefaultAskAutoReplyTimeout, recommendations));
  }
}

/**
 * Go: autoAnswerReplyFacts — the machine facts of an automatic reply recovered from the record: the real wait (ms)
 * from its T0, Go's unused second value (0), and the numbered recommendations from its own lines.
 */
export function autoAnswerReplyFacts(
  lines: readonly capsule.AskLine[],
  reply: capsule.AskLine,
): [elapsedMs: number, unused: number, recommendations: string[] | null] {
  let elapsedMs = 0;
  const at = capsule.parseRFC3339Nano(reply.at ?? '');
  if (at !== null) {
    const t0 = capsule.awaitingSince(lines, reply.step ?? '', reply.spawn ?? 0, reply.ask_at ?? '', at);
    if (t0 !== null) elapsedMs = Number((at - t0) / 1_000_000n);
  }
  let recs: string[] | null = null;
  for (const line of (reply.text ?? '').split('\n')) {
    const i = line.indexOf('. ');
    if (i < 0) continue;
    const bytes = gotext.goLen(line.slice(0, i)); // Go's strings.Index is a byte offset
    if (bytes > 0 && bytes <= 4) (recs ??= []).push(line.slice(i + 2));
  }
  return [elapsedMs, 0, recs];
}

/**
 * Go: autoAnswerProtected — autoAnswerProtectedStop for the current lane and work item; a work item whose content
 * cannot be read is protected.
 */
export async function autoAnswerProtected(d: DriverCore, stepID: string): Promise<boolean> {
  let content = '';
  if (d.wi.capsuleDir !== '') {
    let raw: string;
    try {
      raw = await readFile(join(d.wi.capsuleDir, capsule.WorkItemJSON), 'utf8');
    } catch {
      return true;
    }
    let doc: capsule.WorkItemDoc | null | undefined;
    try {
      doc = decode(capsule.WorkItemDoc, raw);
    } catch {
      return true;
    }
    if (!doc || doc.content === null || doc.content === undefined) return true;
    content = doc.content;
  }
  const isProtected = d.workflow.isGate(stepID) || d.workflow.protectedStop(stepID);
  const verifiable = d.cfg.laneVerifiable ? d.cfg.laneVerifiable(d.workflow.name) : true;
  return autoAnswerProtectedStop(isProtected, verifiable, content);
}
