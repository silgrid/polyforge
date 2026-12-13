// stepfollowup.ts — `pf step followup`: the lane's wrap step reports its work item's follow-ups to the ledger.
//
//	followup.add  {title, body?, area?, severity?, note?, recurs?}   one item the delivery leaves for later
//	followup.list {state?, area?, mine?}                              the project's items (mine: those this work item reported)
//
// Only the lane's wrap step reports (the ledger is written while the work item wraps up, the hub checks it too):
// another step is refused. The work item is the one the step token names — an args key naming one is refused — and
// the report reaches AIHub's signed route on the Cell's machine key, where AIHub checks this machine holds the
// session. A report is made at once, not pending: the same report again is the same row.
//
// An item reported a second time (a second work item, or the step judging it the same as an existing one with
// recurs) is no longer a note but a check to write: the report files one work item for it, claiming the item in the
// same AIHub transaction, so a third report files none. Its source is ai, so it waits for a maintainer's approval.
//
// Reach: step agents only (stepcall.ts), and only their own work item.

import { diagnosticString as quoted } from '@polyforge/kernel';
import { stepInput, trimSpace } from '../request.ts';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { type GoRawJSON } from '../../../kernel/src/index.ts';
import { ERROR_CODES, type api, compact, wistatus } from '@polyforge/contract/host';
import { asPfError, PfError } from '@polyforge/kernel';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { capsuleLaneGraph } from './lanegraph.ts';
import type { StepCall } from './stepcall.ts';
import type { StepHub } from './types.ts';

interface AddArgs {
  title?: string;
  body?: string;
  area?: string;
  severity?: string;
  note?: string;
  recurs?: string;
}

/** The occurrences at which an unclaimed item becomes a check to write. */
export const EncodeCheckAt = 2;

/** The answer of followup.add: AIHub's, and the work item filed for a recurring item ("" = none). */
export interface StepFollowupAnswer {
  followup: api.Followup;
  created: boolean;
  linked: boolean;
  encode_check?: string;
}

function followupRow(f: api.Followup): api.Followup {
  const sources = f.sources?.map(s => ({
    work_item_id: s.work_item_id ?? '', slug: s.slug ?? '', note_id: s.note_id || undefined,
    step: s.step || undefined, machine_id: s.machine_id || undefined, created_at: s.created_at ?? '',
  })) ?? null;
  return {
    id: f.id ?? '', project: f.project ?? '', fp: f.fp ?? '', title: f.title ?? '', body: f.body || undefined,
    area: f.area || undefined, severity: f.severity ?? '', state: f.state ?? '', claim_wi: f.claim_wi || undefined,
    claim_slug: f.claim_slug || undefined, reason: f.reason || undefined, occurrences: f.occurrences ?? 0, sources,
    created_by: f.created_by ?? '', created_at: f.created_at ?? '', updated_at: f.updated_at ?? '',
    resolved_by: f.resolved_by || undefined, resolved_at: f.resolved_at || undefined,
  };
}

const hostOwned = ['wi', 'work_item', 'work_item_id', 'step', 'project'];

function refuseHostOwned(raw: GoRawJSON | undefined): void {
  let v: unknown;
  try {
    v = JSON.parse(raw?.text || '{}');
  } catch {
    return; // stepInput names the defect
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return;
  for (const k of hostOwned) {
    if (Object.hasOwn(v, k)) {
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, `followup: ${quoted(k)} is not yours to give — a follow-up is your own work item's, reported from your step`);
    }
  }
}

function hubRefusal(err: unknown): never {
  if (err instanceof AihubError && err.code === 'HTTP-404') {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, 'followup: the AIHub predates the follow-up ledger (it has no ledger routes); nothing was reported', undefined, { cause: err });
  }
  if (err instanceof AihubTransportError) {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, `followup: the AIHub did not answer (${err.message}); run the same command again later — the same report is one row`, undefined, { cause: err });
  }
  throw err;
}

type FollowupHub = Pick<StepHub, 'stepAddFollowup' | 'followups' | 'createWorkItemStamped'>;

/**
 * The work item filed for an item seen twice: a draft of the item's project, source ai, following up the reporting
 * work item and claiming the item in the same transaction. A claim another work item holds means it was filed
 * already (a repeated report after a lost answer): that work item is answered, nothing new is filed.
 */
export async function fileEncodeCheck(hub: FollowupHub, project: string, wi: string, f: api.Followup): Promise<string> {
  const sources = (f.sources ?? []).map((s) => s.slug).join(', ');
  const content =
    `## 背景\n\n跟进台账里的这一条已经出现 ${f.occurrences} 次（来源：${sources}），按规矩不再补一段说明，而是把它编码成检查（测试、lint 或门禁）。\n\n` +
    `- 条目：${f.title}\n- 台账 id：${f.id}\n` +
    (f.area ? `- 组件或领域：${f.area}\n` : '') +
    (f.body ? `\n## 条目原文\n\n${f.body}\n` : '');
  try {
    const raw = await hub.createWorkItemStamped(
      {
        project,
        goal: `编码成检查：${f.title}`,
        content,
        relations: [{ kind: 'follows_up', from: wi }],
        claims_followups: [f.id],
      },
      wistatus.SourceAI,
    );
    const item = JSON.parse((raw ?? Buffer.alloc(0)).toString('utf8')) as { slug?: string; id?: string };
    return item.slug || item.id || '';
  } catch (err) {
    const ae = asPfError(err);
    if (ae !== null && ae.code === ERROR_CODES.ErrCoreConflict && ae.detail.includes(f.id)) {
      const now = await hub.followups(project, { state: 'all', source: wi });
      return now.followups?.find((x) => x.id === f.id)?.claim_slug ?? '';
    }
    throw err;
  }
}

export async function followupVerb(sc: StepCall, verb: string, raw: GoRawJSON | undefined): Promise<EngineResponse> {
  refuseHostOwned(raw);
  if (sc.cell.hub === null) return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'followup: this Cell has no AIHub configured');
  const hub = sc.cell.hub;
  switch (verb) {
    case 'followup.add': {
      const wf = await capsuleLaneGraph(sc.j.capsuleDir);
      if (!(wf?.isWrap(sc.j.step) ?? false)) {
        return answerError(ERROR_CODES.ErrDaemonForbidden, `followup: step ${quoted(sc.j.step)} is not its lane's wrap step — only the wrap step reports the follow-ups; record yours as a run note (\`pf step note --kind out-of-scope\`)`);
      }
      const a: AddArgs = stepInput(raw, ['title', 'body', 'area', 'severity', 'note', 'recurs']);
      const title = trimSpace(a.title ?? '');
      if (title === '' || /[\r\n]/.test(title)) return answerError(ERROR_CODES.ErrDaemonBadInput, 'followup: --title is one non-empty line');
      const req: api.FollowupAdd = { title, step: sc.j.step };
      if (a.body) req.body = a.body;
      if (a.area) req.area = a.area;
      if (a.severity) req.severity = a.severity;
      if (a.note) req.note_id = a.note;
      if (a.recurs) req.recurs = a.recurs;
      const out = await hub.stepAddFollowup(sc.j.wi, req).catch(hubRefusal);
      const answer: StepFollowupAnswer = { ...out };
      const f = out.followup;
      if (f.state === 'unclaimed' && f.occurrences >= EncodeCheckAt) {
        answer.encode_check = await fileEncodeCheck(hub, sc.j.project, sc.j.wi, f).catch(hubRefusal);
      }
      return answerJSON(200, compact(JSON.stringify({
        followup: followupRow(f), created: answer.created ?? false, linked: answer.linked ?? false,
        encode_check: answer.encode_check || undefined,
      })));
    }
    case 'followup.list': {
      const a = stepInput(raw, ['state', 'area'], { mine: true });
      const l = await hub.followups(sc.j.project, { state: a.state || 'all', area: a.area ?? '', source: a.mine ? sc.j.wi : '' }).catch(hubRefusal);
      return answerJSON(200, compact(JSON.stringify({
        followups: l.followups?.map(followupRow) ?? null, total: l.total ?? 0, next: l.next || undefined,
      })));
    }
  }
  return answerError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb ${quoted(verb)} (followup.add, followup.list)`);
}
