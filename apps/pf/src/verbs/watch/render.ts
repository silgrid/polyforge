// render.ts — the human form of one `pf watch <wi> --once` snapshot
// (polyforge#286 dev.29 C6; Go: internal/polyforge/watcher/render.go):
// the state, the current step and its age, the last work signal and the
// latest events. Agent-authored text is stripped of control characters; ids are
// reduced to a safe charset.

import { capsule } from '@polyforge/execution';
import { trimSpace } from '@polyforge/contract/host';
import { GoRawJSON } from '../../../../../packages/kernel/src/index.ts';
import type { api, protocol } from '../../../../../packages/contract/index.ts';
import { leaseKeysText, leaseProjectionLine } from '../../shared/wi.ts';
import { safeID, statusClass } from './decision.ts';

/** Labels of the derived work item state. */
export const StateQueued = 'queued/preparing';
export const StateRunning = 'running';
const maxFieldWidth = 60;

/** A decoded Go map: a Map or a plain object (own keys only). */
function mapGet<T>(m: Record<string, T> | ReadonlyMap<string | number, T> | null | undefined, k: string): T | undefined {
  if (!m) return undefined;
  if (m instanceof Map) return m.get(k);
  return Object.hasOwn(m, k) ? (m as Record<string, T>)[k] : undefined;
}

/**
 * StateLabel: the one-word state. The hub status of a manual close
 * outranks a stale execution.json; a work item the station holds nothing
 * for yet is queued/preparing — a normal transient, never an error.
 */
export function stateLabel(s: protocol.WatchSnapshot): string {
  const hub = s.hub_status ?? '';
  if (hub !== '' && statusClass.has(hub)) return statusClass.get(hub)!;
  const ex = s.execution;
  if (!ex) return StateQueued;
  const ws = ex.workflow_status ?? '';
  if (statusClass.has(ws)) return statusClass.get(ws)!;
  if (ws === '' || ws === 'running') return StateRunning;
  return clean(ws);
}

/** FormatOnce: the `pf watch <wi> --once` snapshot for a human; maxEvents ≤ 0 shows every event. */
export function formatOnce(s: protocol.WatchSnapshot, now: Date, maxEvents: number): string {
  let b = '';
  if ((s.slug ?? '') !== '') b += `work item:  ${safeID(s.slug!)} (${safeID(s.work_item ?? '')})\n`;
  else b += `work item:  ${safeID(s.work_item ?? '')}\n`;
  b += `status:     ${stateLabel(s)}\n`;
  if ((s.holder_machine ?? '') !== '') b += `holder:     ${safeID(s.holder_machine!)}\n`;
  let landing = leaseProjectionLine(s.landing_lock);
  if (landing !== '') {
    const keys = leaseKeysText(s.landing_lock);
    if (keys !== '') landing += ' — ' + keys;
    b += `landing:    ${landing}\n`;
  }
  if ((s.progress_error ?? '') !== '') b += `progress:   不可用（${clean(s.progress_error!)}）\n`;
  const ex = s.execution;
  if (!ex) {
    if (s.known || s.queued) b += 'note:       submitted, not yet registered with a monitor (queued/preparing, not an error)\n';
    else b += 'note:       this daemon holds nothing for the work item yet (queued/preparing, or not submitted here)\n';
  } else {
    b += `workflow:   ${clean(ex.workflow_status ?? '')}\n`;
    const cur = ex.current_step ?? '';
    if (cur !== '') {
      let line = clean(cur);
      const st = mapGet(ex.steps, cur);
      if (st !== undefined) {
        line += ' (' + clean(st.status ?? '');
        // the age since its start reads "running" only while the step runs: a done step, or one a blocked
        // workflow parks, shows its status alone
        const runs = st.status === capsule.StepInProgress && (ex.workflow_status ?? '') === capsule.WorkflowStatusRunning;
        const age = runs ? ageSince(st.started_at ?? '', now) : null;
        if (age !== null) line += ', running ' + formatAgeNs(age);
        line += ')';
      }
      b += `step:       ${line}\n`;
    }
    // the rewinds the owner's word orders never spend the agents' budget,
    // and the lane-declared uncounted class keeps its own tally: apart
    const rw = ex.rewinds;
    if (rw && ((rw.agent ?? 0) > 0 || (rw.owner ?? 0) > 0 || (rw.uncounted ?? 0) > 0)) {
      let line = `agent ${rw.agent ?? 0}/${rw.max_rewinds ?? 0} (max_rewinds), owner-initiated ${rw.owner ?? 0} (charged to no budget)`;
      if ((rw.uncounted ?? 0) > 0) line += `, lane-declared uncounted ${rw.uncounted}/${rw.max_uncounted_rewinds ?? 0}`;
      b += `rewinds:    ${line}\n`;
    }
  }
  const j = s.job;
  if (j && j.last_progress_ago_sec !== null && j.last_progress_ago_sec !== undefined) {
    b += `last signal: ${formatAge(BigInt(j.last_progress_ago_sec))} ago\n`;
  }
  const p = s.progress;
  if (p) {
    if ((p.command ?? '') !== '') b += `command:    ${clean(p.command!)}\n`;
    if (p.recent_files && p.recent_files.length > 0) b += `files:      ${clean(p.recent_files.join(', '))}\n`;
    if (p.tool_calls !== null && p.tool_calls !== undefined) b += `tool calls: ${p.tool_calls}\n`;
    if (p.wait_calls !== null && p.wait_calls !== undefined) b += `wait calls: ${p.wait_calls} (${p.wait_seconds ?? 0}s)\n`;
  }
  let evs = s.events ?? [];
  if (maxEvents > 0 && evs.length > maxEvents) evs = evs.slice(evs.length - maxEvents);
  if (evs.length > 0) {
    b += 'events:\n';
    for (const e of evs) b += `  #${e.seq ?? 0} ${clean(e.at ?? '')} ${clean(e.kind ?? '')}${overrideEventSuffix(e)}\n`;
  }
  return b;
}

/**
 * formatNotes: the run notes block that ends `pf watch <wi> --once` — each note's id, kind, state and title, oldest
 * first; nothing when the work item has none; why when its AIHub could not answer (the snapshot above still stands).
 */
export function formatNotes(list: api.RunNotesList | undefined, failure: string): string {
  if (failure !== '') {
    const reason = [...cleanMultiline(failure).replaceAll('\n', ' ')];
    return `notes:      unavailable (${reason.length > 160 ? reason.slice(0, 160).join('') + '…' : reason.join('')})\n`;
  }
  const notes = list?.notes ?? [];
  if (notes.length === 0) return '';
  let b = `notes:      ${notes.length}\n`;
  for (const n of notes) b += `  ${safeID(n.id ?? '')} ${clean(n.kind ?? '')} ${clean(n.state ?? '')}: ${clean(n.title ?? '')}\n`;
  return b;
}


/** overrideEventSuffix: an overlay event's inline summary (polyforge#25) — operator, step, new value; "" for any other kind or an empty body. */
export function overrideEventSuffix(e: protocol.EventEntry): string {
  if (e.kind !== 'override_set' && e.kind !== 'override_clear') return '';
  if (!(e.body instanceof GoRawJSON)) return '';
  let body: { step?: string; aspect?: string; value?: string; operator?: string };
  try {
    const data = JSON.parse(e.body.text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
    body = {};
    for (const [key, value] of Object.entries(data)) {
      const field = key.toLowerCase();
      if (field !== 'step' && field !== 'aspect' && field !== 'value' && field !== 'operator') continue;
      if (value === null) continue;
      if (typeof value !== 'string') return '';
      body[field] = value;
    }
  } catch {
    return '';
  }
  const { step = '', aspect = '', value = '', operator = '' } = body;
  if (step === '' && aspect === '' && value === '' && operator === '') return '';
  return ` step=${step} aspect=${aspect} value=${value} by=${operator}`;
}

/** The age of an RFC 3339 stamp at now in nanoseconds (0 for a future one); null for an empty or unparsable stamp. */
function ageSince(ts: string, now: Date): bigint | null {
  const match = /^(\d{4}-\d\d-\d\d)T(\d\d?):(\d\d):(\d\d)(?:[.,](\d+))?(?:Z|([+-])(\d\d):(\d\d))$/.exec(ts);
  if (!match) return null;
  const [, day, hour, minute, second, fraction = '', sign, zh = '0', zm = '0'] = match;
  if (Number(hour) > 23 || Number(zh) > 24 || Number(zm) > 60) return null;
  const instant = new Date(`${day}T${hour!.padStart(2, '0')}:${minute}:${second}Z`);
  if (!Number.isFinite(instant.getTime()) || !instant.toISOString().startsWith(day!)) return null;
  const offset = (Number(zh) * 60 + Number(zm)) * (sign === '-' ? -60_000 : 60_000);
  const nanos = BigInt(fraction.slice(0, 9).padEnd(9, '0'));
  const d = BigInt(now.getTime() - instant.getTime() + offset) * 1_000_000n - nanos;
  return d > 0n ? d : 0n;
}

/** FormatAge over whole seconds (Go: int64(d / time.Second)): 45s, 4m12s, 2h05m. */
function formatAge(secs: bigint): string {
  const s = secs;
  if (s < 60n) return `${s}s`;
  if (s < 3600n) return `${s / 60n}m${String(s % 60n).padStart(2, '0')}s`;
  return `${s / 3600n}h${String((s % 3600n) / 60n).padStart(2, '0')}m`;
}

/** FormatAge of a duration in nanoseconds (render.go:180). */
export function formatAgeNs(ns: bigint): string {
  return formatAge(ns / 1_000_000_000n);
}

/** A C0/C1 control or DEL (render.go: r < 0x20 || r == 0x7f || 0x80 <= r < 0xa0). */
function isControl(cp: number): boolean {
  return cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp < 0xa0);
}

/** cleanMultiline: agent text without terminal controls, its lines kept (tabs become spaces). */
export function cleanMultiline(s: string): string {
  let b = '';
  for (const ch of trimSpace(s.replaceAll('\r\n', '\n'))) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\n') b += ch;
    else if (ch === '\t') b += ' ';
    else if (!isControl(cp)) b += ch;
  }
  return b;
}

/** clean: one field without control characters, cut at 60 runes ("…" added). */
export function clean(s: string): string {
  const rs: string[] = [];
  for (const ch of s) if (!isControl(ch.codePointAt(0)!)) rs.push(ch);
  return rs.length > maxFieldWidth ? rs.slice(0, maxFieldWidth).join('') + '…' : rs.join('');
}

