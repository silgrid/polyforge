// `pf step followup`: only the lane's wrap step reports (the hub checks it too), and only for the work item its token
// names: a key naming one is refused. A report is made at once, and the same report again is the same row.
//
// An item reported a second time (by a second work item, or judged the same with recurs) is a check to write, not a note:
// one work item is filed for it in the AIHub transaction that claims the item, so a third report files none. Its source
// is ai, so it waits for a maintainer's approval.

import { diagnosticString as quoted } from '@polyforge/kernel';
import { stepArgs, trimSpace } from '../request.ts';
import { type GoRawJSON } from '@polyforge/kernel';
import { ERROR_CODES, type api, compact, wistatus } from '@polyforge/contract/host';
import { asPfError } from '@polyforge/kernel';
import type { EngineResponse } from '@polyforge/contract/host';
import { answerError, answerJSON } from '@polyforge/contract/host';
import { stepHubRefusal } from './hub-data.ts';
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

/** encode_check: the work item filed for a recurring item ("" = none). */
export interface StepFollowupAnswer {
  followup: api.Followup;
  created: boolean;
  linked: boolean;
  encode_check?: string;
}

function hubRefusal(err: unknown): never {
  stepHubRefusal(
    'followup: the AIHub predates the follow-up ledger (it has no ledger routes); nothing was reported',
    'the same report is one row',
    err,
  );
}

type FollowupHub = Pick<StepHub, 'stepAddFollowup' | 'followups' | 'createWorkItemStamped'>;

/** A claim another work item holds means it was filed already (a report repeated after a lost answer): that one is answered. */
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
  const hub = sc.cell.hub;
  switch (verb) {
    case 'followup.add': {
      const a: AddArgs = stepArgs(raw, {
        title: 'string', body: 'string', area: 'string', severity: 'string', note: 'string', recurs: 'string',
      }) as AddArgs;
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
        followup: f, created: answer.created ?? false, linked: answer.linked ?? false,
        encode_check: answer.encode_check || undefined,
      })));
    }
    case 'followup.list': {
      const a = stepArgs(raw, { state: 'string', area: 'string', mine: 'bool' }) as { state?: string; area?: string; mine?: boolean };
      const l = await hub.followups(sc.j.project, { state: a.state || 'all', area: a.area ?? '', source: a.mine ? sc.j.wi : '' }).catch(hubRefusal);
      return answerJSON(200, compact(JSON.stringify({
        followups: l.followups ?? null, total: l.total ?? 0, next: l.next || undefined,
      })));
    }
  }
  return answerError(ERROR_CODES.ErrDaemonBadInput, `no pf step verb ${quoted(verb)} (followup.add, followup.list)`);
}
