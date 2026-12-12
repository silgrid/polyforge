import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { SubagentWorktree } from '../../../../packages/contract/src/index.ts';
import { CommandOutcomeUnknown, errorText, WriteRefused } from '../../../../packages/contract/src/index.ts';
import type { SubagentWorktreeState } from '../../../../packages/contract/src/index.ts';
import { changesText, removedText } from './subagent-worktree.ts';
import './subagent-worktree.css';
import { connectionLost } from './host-login.ts';
import { useAfterOutage } from './after-outage.ts';

/**
 * The git worktree of a Pi sub-agent started with `isolation: "worktree"` (pi-extensions/PROTOCOL.md §11): its branch,
 * path and state, what it holds now (read from the host), and 「移除 worktree」 (asked twice) once the agent ended and
 * kept it. Shown in the sub-agent's detail drawer and on its card.
 */

export type WorktreeActions = {
  read(agentId: string): Promise<SubagentWorktreeState>;
  remove(agentId: string): Promise<SubagentWorktreeState>;
};

/** The session's worktree calls, for the cards (SessionView provides them). */
export const WorktreeActionsContext = createContext<WorktreeActions | undefined>(undefined);

const stateLabel = { active: '子 Agent 正在其中工作', kept: '已保留（有改动）', removed: '已移除' } as const;

/**
 * `worktree`: as last reported (an event or the tool row); `running`: the agent still runs. The live state is read when
 * the panel is first seen (inside a closed card: when the card opens) and again once the agent ended.
 */
export function WorktreePanel({ worktree, running, read, remove }: {
  worktree: Pick<SubagentWorktree, 'path' | 'branch' | 'state'>;
  running: boolean;
  read?: () => Promise<SubagentWorktreeState>;
  remove?: () => Promise<SubagentWorktreeState>;
}) {
  const [live, setLive] = useState<SubagentWorktreeState>();
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [done, setDone] = useState('');
  const [seen, setSeen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const latest = useRef(read);
  useLayoutEffect(() => { latest.current = read; });

  // Inside a closed card the panel counts as seen once the card opens.
  useEffect(() => {
    const details = root.current?.closest('details');
    if (!details || details.open) return setSeen(true);
    const opened = () => { if (details.open) setSeen(true); };
    details.addEventListener('toggle', opened);
    return () => details.removeEventListener('toggle', opened);
  }, []);

  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const outage = useAfterOutage();
  useEffect(() => {
    if (!seen || !latest.current) return;
    let current = true;
    latest.current().then(value => {
      if (!current) return;
      setLive(value);
      setError('');
    }, failure => {
      if (!current) return;
      if (connectionLost(failure)) outage.lost();
      else setError(`读取 worktree 状态失败：${errorText(failure)}`);
    });
    return () => { current = false; };
  }, [seen, running, outage.again]);

  const state = running ? 'active' : live?.state ?? worktree.state;
  const changes = live?.changes;

  async function confirmRemove() {
    if (!remove) return;
    setRemoving(true);
    setError('');
    try {
      const value = await remove();
      setLive(value);
      setDone(removedText(value));
    } catch (failure) {
      // The host's refusals say what happened; anything else gets the context.
      setError(failure instanceof CommandOutcomeUnknown || failure instanceof WriteRefused ? errorText(failure) : `没有移除 worktree：${errorText(failure)}`);
    } finally {
      setRemoving(false);
      setConfirming(false);
    }
  }

  return <section ref={root} className="subagent-worktree" aria-label="隔离 worktree" data-state={state}>
    <h3>隔离 worktree</h3>
    <dl>
      <div><dt>分支</dt><dd><code>{live?.branch ?? worktree.branch}</code></dd></div>
      <div><dt>路径</dt><dd><code>{live?.path ?? worktree.path}</code></dd></div>
      <div><dt>状态</dt><dd data-worktree-state={state}>{stateLabel[state]}</dd></div>
      {changes && state !== 'removed' && <div><dt>改动</dt><dd>{changesText(changes)}</dd></div>}
    </dl>
    {changes?.stat && state !== 'removed' && <pre className="subagent-worktree-stat" tabIndex={0} aria-label="worktree 改动统计">{changes.stat}</pre>}
    {state === 'kept' && !running && remove && (confirming
      ? <div className="subagent-worktree-confirm" role="group" aria-label="确认移除 worktree">
        <span>移除这个 worktree？其中未提交的改动会一并删除；分支上有提交时保留分支。</span>
        <button type="button" className="subagent-worktree-danger" autoFocus disabled={removing} onClick={() => void confirmRemove()}>
          {removing ? '正在移除…' : '确认移除'}</button>
        <button type="button" disabled={removing} onClick={() => setConfirming(false)}>取消</button>
      </div>
      : <button type="button" onClick={() => { setDone(''); setError(''); setConfirming(true); }}>移除 worktree</button>)}
    {done && <p className="subagent-worktree-note" role="status">{done}</p>}
    {error && <p className="subagent-worktree-error" role="alert">{error}</p>}
  </section>;
}

/** A card's worktree (its tool row names the agent): the session's calls from context, static without them. */
export function CardWorktree({ worktree, running }: { worktree: SubagentWorktree; running: boolean }) {
  const actions = useContext(WorktreeActionsContext);
  const agentId = worktree.agentId;
  return <WorktreePanel worktree={worktree} running={running}
    read={actions && agentId ? () => actions.read(agentId) : undefined}
    remove={actions && agentId ? () => actions.remove(agentId) : undefined} />;
}
