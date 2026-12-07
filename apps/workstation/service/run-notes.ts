import { cellOutOfScope, cellsOf, isProfile, mapLimited, noPairs, scopePairs, scopeUnavailable, workspaceParam } from './data-scope.ts';
import type { Cell } from './data-scope.ts';
import { HttpError, json, readJson, record, refused, requestAborted, writeError } from './http.ts';
import type { Data } from './http.ts';
import { failureReport, jsonOf, pfHttpError, PfRefusal, readFailure, settled, wire } from './station-pf.ts';
import type { Pf, ReadFailure } from './station-pf.ts';
import { api } from '@polyforge/pf-core/contract';
import { fileNoteDisagree, fileNoteList, fileNoteResolve } from '@polyforge/pf-cli/verbs/file';
import type { RouteHandler, WorkspaceScope } from './workspace-index.ts';

// The 「待确认」 tab's data: the run notes waiting for the signed-in owner across the workspace scope's Cells, and the
// owner's conclusion of one. Every read and write is an in-process `pf file note` of the note's Cell.
//
// Reach: the host login only (the service's own auth); a step or task token is not a login, so no step agent reaches
// these routes.

const noteId = /^win_[A-Za-z0-9]{1,64}$/;
const workItemRef = /^(?:wi_[A-Za-z0-9]{1,64}|[A-Za-z0-9][A-Za-z0-9_.-]{0,127}#[0-9]{1,19})$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const readTimeout = 30_000;
const writeTimeout = 30_000;
const pairConcurrency = 4;
const notesUnavailable = '无法读取待确认的运行记录。';
const resolveUnknown = '无法确认处理结果是否已记录，请刷新核对，勿重复提交。';

/** One listed note as the page reads it. */
type NoteRow = {
  profile: string; id: string; wi: string; slug: string; goal: string; ticketStatus: string; kind: string; title: string;
  body: string; evidence: string; step: string; round: number; notedAt: string; state: string;
};

function text(value: unknown, max: number): string {
  return typeof value === 'string' && value.isWellFormed() ? value.slice(0, max) : '';
}

/** A note of the Cell's AIHub, kept only when its work item belongs to one of the Cell's projects in scope. */
function noteRow(cell: Cell, n: api.RunNote, tickets: Map<string, api.RunNoteTicket>): NoteRow | undefined {
  const project = n.slug.slice(0, n.slug.lastIndexOf('#'));
  if (!noteId.test(n.id) || !cell.projects.includes(project)) return;
  const t = tickets.get(n.work_item_id);
  return {
    profile: cell.profile, id: n.id, wi: n.work_item_id, slug: n.slug, goal: text(t?.goal, 500), ticketStatus: text(t?.status, 32),
    kind: n.kind, title: text(n.title, 200), body: text(n.body, 8192), evidence: text(n.evidence, 8192), step: text(n.step, 64),
    round: Number(n.round ?? 0), notedAt: n.noted_at, state: n.state,
  };
}

/** The resolve body's fields, checked before any pf call. */
function resolveInput(input: Data): { profile: string; note: string; req: api.RunNoteResolve } | { profile: string; note: string; disagree: string } {
  const { profile, note, decision, reason, deferMilestone, deferWi } = input;
  const keys = ['profile', 'workspace', 'note', 'decision', 'reason', 'deferMilestone', 'deferWi'];
  const oneLine = (v: unknown, max: number) => v === undefined || (typeof v === 'string' && v.length <= max && v.isWellFormed() && !controls.test(v));
  if (Object.keys(input).some(key => !keys.includes(key)) || !isProfile(profile) || typeof note !== 'string' || !noteId.test(note) ||
      !oneLine(reason, 500) || !oneLine(deferMilestone, 200) || !oneLine(deferWi, 200)) {
    throw refused(400, '待确认条目或处理参数无效。');
  }
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (decision === 'agree') return { profile, note, req: { decision: 'agree', reason: why } };
  if (decision === 'disagree') {
    if (!why) throw refused(400, '不同意时请写一句理由。');
    return { profile, note, disagree: why };
  }
  if (decision !== 'defer') throw refused(400, '处理方式无效。');
  const milestone = typeof deferMilestone === 'string' ? deferMilestone.trim() : '';
  const wi = typeof deferWi === 'string' ? deferWi.trim() : '';
  if (!milestone === !wi) throw refused(400, '延后时请填写后置处理：一个里程碑或一张工单，二选一。');
  if (wi && !workItemRef.test(wi)) throw refused(400, '后置处理的工单编号无效。');
  return { profile, note, req: { decision: 'defer', reason: why, ...(milestone ? { defer_milestone: milestone } : { defer_wi: wi }) } };
}

export function createRunNotesRoute(pf: Pf, scope: WorkspaceScope): RouteHandler {
  /** The unresolved notes the owner may conclude, of one Cell. */
  async function cellNotes(cell: Cell, signal: AbortSignal): Promise<{ rows?: NoteRow[]; failure?: ReadFailure }> {
    const result = await settled(pf.cell('file note list', { profile: cell.profile, cwd: cell.cwd },
      async ctx => fileNoteList(ctx, { state: 'unresolved', related: true }), { timeoutMs: readTimeout, signal }));
    if (result instanceof PfRefusal) {
      return { failure: readFailure(`AIHub ${cell.profile}`, '读取待确认的运行记录', 'file note list', cell, readTimeout, result, '运行记录列表') };
    }
    const tickets = new Map((result.tickets ?? []).map(t => [t.id, t]));
    return { rows: (result.notes ?? []).flatMap(n => noteRow(cell, n, tickets) ?? []) };
  }

  async function resolve(cell: Cell, input: ReturnType<typeof resolveInput>, verify: () => void) {
    const result = 'disagree' in input
      ? await settled(pf.cell('file note resolve --disagree', { profile: cell.profile, cwd: cell.cwd }, async ctx => {
        const r = await fileNoteDisagree(ctx, { note: input.note, reason: input.disagree });
        return { ...record(wire(api.RunNote, r.note)), followup_wi: r.followup };
      }, { timeoutMs: writeTimeout }))
      : await settled(pf.cell('file note resolve', { profile: cell.profile, cwd: cell.cwd },
        async ctx => jsonOf(await fileNoteResolve(ctx, { note: input.note, req: input.req })), { timeoutMs: writeTimeout }));
    verify();
    if (result instanceof PfRefusal) {
      if (result.declined && result.code) throw pfHttpError(result, result.reason() || '处理被拒绝。', { write: true });
      throw new HttpError(502, resolveUnknown, { ok: false, outcome: 'unknown' });
    }
    const n = record(result);
    if (!n || n.id !== input.note || typeof n.state !== 'string') throw new HttpError(502, resolveUnknown, { ok: false, outcome: 'unknown' });
    return { ok: true, note: { id: n.id, state: n.state, ...(typeof n.resolved_basis === 'string' ? { resolvedBasis: n.resolved_basis } : {}),
      ...(typeof n.followup_wi === 'string' && n.followup_wi ? { followupWi: n.followup_wi } : {}) } };
  }

  return async (req, res, url, { verify }) => {
    const route = /^\/api\/polyforge\/notes(\/resolve)?$/.exec(url.pathname);
    if (!route) return false;
    const writing = route[1] !== undefined;
    if (writing ? req.method !== 'POST' : req.method !== 'GET') throw new HttpError(405, 'Method not allowed.');
    if (writing) {
      let answered: Data;
      try {
        verify();
        if ([...url.searchParams.keys()].length) throw new HttpError(400, '查询参数无效。');
        const body = await readJson(req, 16 * 1024);
        verify();
        const input = resolveInput(body);
        const pairs = await scopePairs(scope, workspaceParam(body.workspace));
        verify();
        if (!pairs) throw refused(503, scopeUnavailable);
        const cell = cellsOf(pairs).find(c => c.profile === input.profile);
        if (!cell) throw refused(403, cellOutOfScope);
        answered = await resolve(cell, input, verify);
      } catch (error) { throw writeError(error); }
      json(res, 200, answered);
      return true;
    }
    verify();
    for (const key of url.searchParams.keys()) {
      if (key !== 'workspace' || url.searchParams.getAll(key).length !== 1) throw refused(400, '查询参数无效。');
    }
    const pairs = await scopePairs(scope, workspaceParam(url.searchParams.get('workspace')));
    verify();
    if (!pairs?.length) {
      json(res, 200, { notes: [], unavailable: pairs ? noPairs : scopeUnavailable, ...(pairs ? { unconfigured: true } : {}) });
      return true;
    }
    const cells = cellsOf(pairs);
    const signal = requestAborted(res);
    const reads = await mapLimited(cells, pairConcurrency, cell => cellNotes(cell, signal));
    verify();
    const failures = reads.flatMap(r => r.failure ? [r.failure] : []);
    const report = failureReport(failures, notesUnavailable, 'run-notes');
    const notes = reads.flatMap(r => r.rows ?? []);
    json(res, 200, { notes, ...(failures.length === cells.length ? { error: notesUnavailable } : {}), ...report });
    return true;
  };
}
