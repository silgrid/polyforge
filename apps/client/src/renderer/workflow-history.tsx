import { useEffect, useRef, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { dateMinute } from './format.ts';
import { ConfirmAction } from './settings/confirm-action.tsx';
import { Button, ErrorDetail } from './ui/index.ts';
import { readHistory, readHistoryVersion, rollbackDraft } from './workflow-client.ts';
import type { HistoryVersion, HistoryVersionView } from './workflow-client.ts';
import { DiffView, LaneDocs } from './workflow-parts.tsx';

/**
 * A custom lane's versions in the host's history (WFS §1.3), newest first: each publish of this page and the content a
 * delete removed. Any version can be read — its files, and the diff from it to the lane the workspace runs now. Rolling
 * back (`onRestored`, absent on a phone) is a draft of the lane from that version, published as usual into a new
 * version: no version is removed or rewritten. A `deleted` lane is copied back the same way.
 */
export function WorkflowHistory({ lane, workspace, current, drafts, deleted = false, onRestored }: {
  lane: string; workspace: string;
  /** No lane of this name runs: its last version is its delete (WorkflowsView 已删除). */
  deleted?: boolean;
  /** The version the workspace runs now, when it is one of these. */
  current: number | null;
  /** The lane already has drafts: a rollback leaves them as they are. */
  drafts: number;
  onRestored?: (draftId: string) => void;
}) {
  const [read, setRead] = useState<{ versions?: HistoryVersion[]; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  const [shown, setShown] = useState<number>();
  const [restoring, setRestoring] = useState<HistoryVersion>();
  const made = useRef<string>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    readHistory(lane, workspace, controller.signal).then(versions => { if (!controller.signal.aborted) setRead({ versions }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [lane, workspace, attempt]);
  const versions = read.versions;
  const latest = versions?.[0]?.version ?? 0;
  // A version with the content that runs now (the current one, or one it was rolled back to) is no rollback.
  const running = versions?.find(item => item.version === current)?.contentHash;
  return <section className="wf-history" aria-label="历史版本">
    <h3>历史版本</h3>
    {read.error ? <div className="wf-history-error">
      <ErrorDetail>{`无法读取历史版本：${read.error}`}</ErrorDetail>
      <Button size="small" onClick={() => setAttempt(value => value + 1)}>重试</Button>
    </div> : !versions ? <p className="wf-muted" role="status">正在读取历史版本…</p>
      : !versions.length ? <p className="wf-muted">还没有历史版本：在这里发布或删除后，每个版本都会留在主机上，可以查看和回滚。</p>
        : <ol className="wf-history-list" aria-label="版本列表">{versions.map(item => <li key={item.version} data-version={item.version}>
          <div className="wf-history-row">
            <span className="wf-history-name"><strong>v{item.version}</strong>
              {item.version === current && <small className="wf-badge" data-tone="green">当前</small>}
              {item.deleted && <small className="wf-badge">删除前的内容</small>}</span>
            <small className="wf-muted">{[item.at ? dateMinute(item.at) : '', item.rev !== null ? `发布自草稿 rev ${item.rev}` : '']
              .filter(Boolean).join(' · ')}</small>
            <span className="wf-actions">
              <Button size="small" aria-pressed={shown === item.version} onClick={() => setShown(value => value === item.version ? undefined : item.version)}>
                {shown === item.version ? '收起' : '查看'}</Button>
              {onRestored && item.version !== current && !(running && item.contentHash === running) && <Button size="small"
                onClick={() => setRestoring(item)}>{deleted ? '复制回来…' : '回滚到此版本…'}</Button>}
            </span>
          </div>
          {shown === item.version && <VersionView lane={lane} workspace={workspace} version={item.version} />}
        </li>)}</ol>}
    {restoring && onRestored && <ConfirmAction title={deleted ? `把 v${restoring.version} 复制回来？` : `回滚到 v${restoring.version}？`}
      confirmLabel={deleted ? '新建草稿' : '新建回滚草稿'}
      points={[
        `用 v${restoring.version} 的内容新建草稿，审阅发布后成为新版本 v${latest + 1}。`,
        // Content this page did not publish is in no version: publishing replaces it.
        ...deleted ? ['这个工作流已删除：发布后重新回到工作空间。', '历史不删不改，发布前什么都不变。']
          : [current ? `当前的 v${current} 仍留在历史里，历史不删不改。` : '现在的内容不是从这里发布的，发布后会被替换。',
            '发布前，工作空间里的工作流不变。'],
      ]}
      more={drafts > 0 ? <p className="wf-muted">这个工作流已有草稿：它不受影响，这里另建一个草稿。</p> : undefined}
      result={`已用 v${restoring.version} 新建草稿 ${lane}：审阅并发布后${deleted ? '复制回来' : '生成新版本'}。`}
      work={async () => { made.current = (await rollbackDraft(workspace, lane, restoring.version)).id; }}
      onClose={() => setRestoring(undefined)} done={() => { if (made.current) onRestored(made.current); }} />}
  </section>;
}

type Tab = 'diff' | 'files';

/** One version: the diff from it to the lane the workspace runs now, or its files. */
function VersionView({ lane, workspace, version }: { lane: string; workspace: string; version: number }) {
  const [read, setRead] = useState<{ value?: HistoryVersionView; error?: string }>({});
  const [tab, setTab] = useState<Tab>('diff');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    readHistoryVersion(lane, workspace, version, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ value }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [lane, workspace, version, attempt]);
  const view = read.value;
  if (read.error) {
    return <div className="wf-history-error">
      <ErrorDetail>{`无法读取 v${version}：${read.error}`}</ErrorDetail>
      <Button size="small" onClick={() => setAttempt(value => value + 1)}>重试</Button>
    </div>;
  }
  if (!view) return <p className="wf-muted" role="status">正在读取 v{version}…</p>;
  const now = view.current ? `当前版本${view.current.version ? `（v${view.current.version}）` : ''}` : '';
  return <section className="wf-history-view" aria-label={`v${version} 的内容`}>
    <div className="work-segments" role="group" aria-label="查看方式">
      <button type="button" aria-pressed={tab === 'diff'} onClick={() => setTab('diff')}>与当前版本比较</button>
      <button type="button" aria-pressed={tab === 'files'} onClick={() => setTab('files')}>文件</button>
    </div>
    {tab === 'diff' ? <>
      <p className="wf-muted">{view.current ? `从 v${version} 到${now}的改动：+ 是之后加上的，− 是之后去掉的。`
        : `工作空间里已没有这个工作流：下面是 v${version} 的全部内容。`}</p>
      <DiffView files={view.diff} empty={`v${version} 与${now}相同。`} label={`v${version} 与当前版本的差异`} />
    </> : <LaneDocs texts={view.files} />}
  </section>;
}
