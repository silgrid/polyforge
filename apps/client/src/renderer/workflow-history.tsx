import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import { dateMinute } from './format.ts';
import { Button, ErrorDetail } from './ui/index.ts';
import { readPublicVersion } from './workflow-client.ts';
import type { PublicVersionRow, PublicVersionView } from './workflow-client.ts';
import { DiffView, LaneDocs } from './workflow-parts.tsx';
import { connectionLost } from './host-login.ts';
import { useReadAgain } from './after-outage.ts';

/**
 * A public workflow's versions on its AIHub (the history since dev.31: versions never change, a deleted workflow keeps
 * them all), newest first. Any version can be read — its files, and the diff from it to the newest version. `onClone`
 * (absent on a phone) starts a draft from one: under a new name a clone, under its own name (`mine`) its next version.
 */
export function WorkflowHistory({ profile, name, versions, shown, onClone }: {
  profile: string; name: string; versions: readonly PublicVersionRow[];
  /** The version the detail shows. */
  shown: number;
  onClone?: (version: number) => void;
}) {
  const [open, setOpen] = useState<number>();
  const latest = versions[0]?.version ?? 0;
  return <section className="wf-history" aria-label="历史版本">
    <h3>历史版本</h3>
    {!versions.length ? <p className="wf-muted">还没有版本。</p>
      : <ol className="wf-history-list" aria-label="版本列表">{versions.map(item => <li key={item.version} data-version={item.version}>
        <div className="wf-history-row">
          <span className="wf-history-name"><strong>v{item.version}</strong>
            {item.version === latest && <small className="wf-badge" data-tone="green">最新</small>}
            {item.version === shown && item.version !== latest && <small className="wf-badge">正在查看</small>}</span>
          <small className="wf-muted">{[item.publishedAt ? dateMinute(Date.parse(item.publishedAt)) : '', item.builtAgainst ? `发布于 ${item.builtAgainst}` : '']
            .filter(Boolean).join(' · ')}</small>
          <span className="wf-actions">
            <Button size="small" aria-pressed={open === item.version} onClick={() => setOpen(value => value === item.version ? undefined : item.version)}>
              {open === item.version ? '收起' : '查看'}</Button>
            {onClone && <Button size="small" onClick={() => onClone(item.version)}>从此版本克隆…</Button>}
          </span>
        </div>
        {open === item.version && <VersionView profile={profile} name={name} version={item.version} />}
      </li>)}</ol>}
  </section>;
}

type Tab = 'diff' | 'files';

/** One version: the diff from it to the newest version, or its files. */
function VersionView({ profile, name, version }: { profile: string; name: string; version: number }) {
  const [read, setRead] = useState<{ value?: PublicVersionView; error?: string }>({});
  const [tab, setTab] = useState<Tab>('diff');
  const [attempt, setAttempt] = useState(0);
  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const lost = useReadAgain(() => setAttempt(value => value + 1));
  useEffect(() => {
    const controller = new AbortController();
    readPublicVersion(profile, name, version, controller.signal).then(value => { if (!controller.signal.aborted) setRead({ value }); },
      error => {
        if (controller.signal.aborted) return;
        if (connectionLost(error)) lost();
        else setRead({ error: errorText(error) });
      });
    return () => controller.abort();
  }, [profile, name, version, attempt, lost]);
  const view = read.value;
  if (read.error) {
    return <div className="wf-history-error">
      <ErrorDetail>{`无法读取 v${version}：${read.error}`}</ErrorDetail>
      <Button size="small" onClick={() => setAttempt(value => value + 1)}>重试</Button>
    </div>;
  }
  if (!view) return <p className="wf-muted" role="status">正在读取 v{version}…</p>;
  return <section className="wf-history-view" aria-label={`v${version} 的内容`}>
    <div className="work-segments" role="group" aria-label="查看方式">
      <button type="button" aria-pressed={tab === 'diff'} onClick={() => setTab('diff')}>与最新版本比较</button>
      <button type="button" aria-pressed={tab === 'files'} onClick={() => setTab('files')}>文件</button>
    </div>
    {tab === 'diff' ? <>
      <p className="wf-muted">{`从 v${version} 到最新的 v${view.latest} 的改动：+ 是之后加上的，− 是之后去掉的。`}</p>
      <DiffView files={view.diff} empty={`v${version} 就是最新版本。`} label={`v${version} 与最新版本的差异`} />
    </> : <LaneDocs texts={view.files} />}
  </section>;
}
