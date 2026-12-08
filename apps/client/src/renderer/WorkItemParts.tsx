import { useEffect, useState } from 'react';
import { jobDispatchResult, jobDispatchView, jobTranscript } from '../shared/jobs-wire.ts';
import { hostJson } from './host-login.ts';
import { prepFailure, prepRequest, ReadyButton } from './PrepReady.tsx';
import type { TranscriptSource } from './StepTranscript.tsx';
import { Button, ErrorDetail, toast } from './ui/index.ts';
import type { DispatchClient } from './WorkStepPreview.tsx';
import { listWorkflows } from './workflow-client.ts';

// The work item parts the 运行态 panel shows as well as the work page. They live apart from WorkItemsView.tsx so that
// the first screen, which carries the panel, does not pull the work page's own chunk in with them.

const api = '/api/polyforge';
const request = (path: string, { body, signal }: { body?: unknown; signal?: AbortSignal } = {}) =>
  hostJson(path, { signal, ...(body !== undefined ? { method: 'POST', body } : {}) });

/** The Cell a work item runs in, and the workspace whose scope the workstation checks it against. */
export const cellQuery = (wi: string, profile: string, workspace: string | undefined) => ({ wi, profile, ...(workspace ? { workspace } : {}) });

export function dispatchClient(wi: string, profile: string, workspace: string | undefined): DispatchClient {
  const query = cellQuery(wi, profile, workspace);
  return {
    key: JSON.stringify([wi, profile, workspace]),
    async view(signal) {
      const view = jobDispatchView(await request(`${api}/override?${new URLSearchParams(query)}`, { signal }), wi);
      if (!view) throw new Error('主机返回了无效的派发设置。');
      return view;
    },
    async save(step, change) {
      const result = jobDispatchResult(await request(`${api}/override`, { body: { ...query, step, ...change } }));
      if (!result) throw new Error('无法确认派发设置是否已保存，请刷新核对。');
      return result;
    },
  };
}

/** The step agents' conversation of one work item (polyforge#287), read page by page. */
export function transcriptSource(wi: string, profile: string, workspace: string | undefined): TranscriptSource {
  return {
    key: JSON.stringify([wi, profile, workspace]),
    async read({ step, round, spawn, after }, signal) {
      // A dispatch without a recorded round is named by its spawn alone; the workstation refuses it with a step or round.
      const selection: Record<string, string> = spawn !== undefined ? { spawn: String(spawn) }
        : { step, ...(round !== undefined ? { round: String(round) } : {}) };
      const query = new URLSearchParams({ ...cellQuery(wi, profile, workspace), ...selection, ...(after ? { after: String(after) } : {}) });
      const read = jobTranscript(await request(`${api}/transcript?${query}`, { signal }), wi);
      if (!read) throw new Error('主机返回了无效的步骤对话。');
      return read;
    },
  };
}

/**
 * 待人回答: the preparation put questions to a person (they are in the work item's comments). 按建议放行 accepts every
 * recommendation; 回答并重新分析 records the answers and lets the analysis update its plan. A work item an AI started also
 * needs a maintainer's approval, given with either; the AIHub refuses it from anyone else. A ticket filed without a lane
 * (`suggested`: the lane its analysis named, '' none) is confirmed with a lane, the suggested one unless the person picks
 * another; the lane is bound in the same write.
 */
export function PrepDecision({ wi, profile, workspace, aiStarted, onDecided, suggested, asks }: {
  wi: string; profile: string; workspace?: string; aiStarted: boolean; onDecided: () => void; suggested?: string;
  asks?: readonly { trigger: string; text: string }[];
}) {
  const [text, setText] = useState('');
  const [approve, setApprove] = useState(false);
  const [lane, setLane] = useState(suggested ?? '');
  const [names, setNames] = useState<string[]>([]);
  const [releasing, setReleasing] = useState(false);
  const [state, setState] = useState<{ sending?: 'answer'; error?: string; detail?: string }>({});
  const target = { wi, profile, ...(workspace ? { workspace } : {}) };
  const choosing = suggested !== undefined;
  useEffect(() => {
    if (!choosing || !workspace) return;
    const controller = new AbortController();
    // the lanes a person may pick instead: built-in, installed on this AIHub, then the workspace's own
    listWorkflows(workspace, controller.signal).then(list => {
      if (controller.signal.aborted) return;
      const installed = list.hubs.find(hub => hub.profile === profile)?.installs.filter(row => row.status === 'active').map(row => row.name) ?? [];
      setNames([...new Set([...list.builtin.map(row => row.name), ...installed, ...list.local.map(row => row.name)])]);
    }, () => undefined);
    return () => controller.abort();
  }, [choosing, workspace, profile]);
  const blocked = (aiStarted && !approve) || (choosing && !lane);
  async function answer() {
    setState({ sending: 'answer' });
    try {
      await prepRequest(target, 'answer', { text, approve });
      toast('已记下回答，工单回到草稿重新分析');
      setState({});
      setText('');
      onDecided();
    } catch (error) {
      setState(prepFailure(error));
    }
  }
  const options = lane && !names.includes(lane) ? [lane, ...names] : names;
  return <div className="work-callout work-prep-decision" role="group" aria-label="待人回答">
    <strong>这张工单在等人回答</strong>
    <p>准备期的问题列在工单评论里，推荐写在分析的「问人清单」中。按建议放行会把每条推荐记进「已定」；有不同意见就写下回答，分析会据此更新方案。</p>
    {asks && asks.length > 0 && <ol className="work-prep-asks" aria-label="问人清单">
      {asks.map((ask, index) => <li key={index}><span className="work-prep-trigger">{ask.trigger}</span>{ask.text}</li>)}</ol>}
    {choosing && <label className="work-prep-lane">工作流
      <select aria-label="工作流" value={lane} onChange={event => setLane(event.target.value)}>
        {!lane && <option value="">分析没有建议，请选一个</option>}
        {options.map(name => <option key={name} value={name}>{name === suggested ? `${name}（分析建议）` : name}</option>)}
      </select></label>}
    {aiStarted && <label className="work-prep-approve"><input type="checkbox" checked={approve} onChange={event => setApprove(event.target.checked)} />
      同意立项（这张工单由 AI 发起，需要维护者同意）</label>}
    <textarea aria-label="回答" rows={4} value={text} onChange={event => setText(event.target.value)} placeholder="写下你的回答（可选）" />
    <div className="work-prep-actions">
      <ReadyButton target={target} label={choosing ? '绑定工作流并放行' : '按建议放行'} approve={approve} bundle={choosing && lane ? lane : undefined}
        done={choosing ? `已绑定工作流 ${lane} 并放行，工单转为就绪` : '已按建议放行，工单转为就绪'}
        disabled={Boolean(state.sending) || blocked} onBusy={setReleasing} onReady={onDecided} />
      <Button size="small" disabled={Boolean(state.sending) || releasing || !text.trim()} onClick={() => void answer()}>
        {state.sending === 'answer' ? '正在提交…' : '回答并重新分析'}</Button>
    </div>
    {state.error && <ErrorDetail detail={state.detail}>{state.error}</ErrorDetail>}
  </div>;
}
