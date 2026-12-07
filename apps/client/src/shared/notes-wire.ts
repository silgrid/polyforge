import type { ListFailure, NoteDecision, NoteKind, NoteResolveResult, NoteRow, Output } from './contract.ts';
import { listFailure, isoTime, validProfile, validWorkItem } from './jobs-wire.ts';
import { record } from './wire.ts';

// The 「待确认」 tab's wire: `GET /api/polyforge/notes` (the run notes waiting for the owner) and
// `POST /api/polyforge/notes/resolve` (the owner's conclusion of one), checked the way the jobs wire is.

export const noteKinds: readonly NoteKind[] = ['decision', 'question', 'notice', 'out_of_scope', 'risk'];
export const validNote = (value: unknown): value is string => typeof value === 'string' && /^win_[A-Za-z0-9]{1,64}$/.test(value);
const text = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const oneLine = (value: unknown, max: number): value is string => text(value, max) && !/[\r\n]/.test(value) && value.trim() !== '';

function noteRow(value: unknown): NoteRow | undefined {
  const v = record(value);
  if (!validProfile(v.profile) || !validNote(v.id) || !validWorkItem(v.wi) || !oneLine(v.slug, 200) || !text(v.goal, 600) ||
      !text(v.ticketStatus, 32) || !noteKinds.includes(v.kind as NoteKind) || !oneLine(v.title, 300) || !text(v.body, 9000) ||
      !text(v.evidence, 9000) || !text(v.step, 64) || typeof v.round !== 'number' || !isoTime(v.notedAt) || !oneLine(v.state, 32)) return;
  return { profile: v.profile, id: v.id, wi: v.wi, slug: v.slug, goal: v.goal, ticketStatus: v.ticketStatus, kind: v.kind as NoteKind,
    title: v.title, body: v.body, evidence: v.evidence, step: v.step, round: v.round, notedAt: v.notedAt, state: v.state };
}

/** The list: rows the host answered that do not read are left out, never guessed. */
export function noteList(data: Record<string, unknown>): Output<'notes'> {
  if (data.unconfigured === true) return { notes: [], unconfigured: true };
  const failure: ListFailure | undefined = listFailure(data);
  if (!Array.isArray(data.notes) || typeof data.error === 'string') {
    return { notes: null, reason: typeof data.error === 'string' ? data.error : '无法读取待确认的运行记录。', ...(failure ? { failure } : {}) };
  }
  const notes = data.notes.flatMap(row => noteRow(row) ?? []);
  return { notes, ...(failure ? { reason: failure.reason, failure } : {}) };
}

/** The resolve body the host reads; the decision's fields only. */
export function noteResolveBody(profile: string, note: string, change: NoteDecision): Record<string, string> {
  const body: Record<string, string> = { profile, note, decision: change.decision };
  if (change.reason?.trim()) body.reason = change.reason.trim();
  if (change.decision === 'defer') {
    if (change.deferMilestone?.trim()) body.deferMilestone = change.deferMilestone.trim();
    if (change.deferWi?.trim()) body.deferWi = change.deferWi.trim();
  }
  return body;
}

/** A decision as the page sends it, checked before it leaves: a disagreement says why, a deferral names one target. */
export function noteDecision(value: unknown): NoteDecision {
  const { decision, reason, deferMilestone, deferWi } = record(value);
  const opt = (v: unknown, max: number) => v === undefined || (typeof v === 'string' && v.length <= max && !/[\r\n\u0000-\u001f]/.test(v));
  if (!opt(reason, 500) || !opt(deferMilestone, 200) || !opt(deferWi, 200)) throw new Error('处理参数无效。');
  const why = (reason as string | undefined)?.trim() ?? '';
  if (decision === 'agree') return { decision, ...(why ? { reason: why } : {}) };
  if (decision === 'disagree') {
    if (!why) throw new Error('不同意时请写一句理由。');
    return { decision, reason: why };
  }
  if (decision === 'defer') {
    const ms = (deferMilestone as string | undefined)?.trim() ?? '';
    const wi = (deferWi as string | undefined)?.trim() ?? '';
    if (!ms === !wi) throw new Error('延后时请填写后置处理：一个里程碑或一张工单，二选一。');
    return { decision, ...(why ? { reason: why } : {}), ...(ms ? { deferMilestone: ms } : { deferWi: wi }) };
  }
  throw new Error('处理方式无效。');
}

/** The host's answer to a conclusion. */
export function noteResolved(data: Record<string, unknown>): NoteResolveResult | null {
  const note = record(data.note);
  if (data.ok !== true || !validNote(note.id) || !oneLine(note.state, 32)) return null;
  return { kind: 'done', state: note.state, ...(validWorkItem(note.followupWi) ? { followupWi: note.followupWi } : {}) };
}
