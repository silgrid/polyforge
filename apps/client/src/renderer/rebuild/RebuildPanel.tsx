// The 「重建环境」 page (polyforge#319), opened from a workspace's 「⋯ → 重建环境」 (where the import conversation's last step
// sends the owner) and behind 添加工作空间's result when it bound projects: what the workspace's repositories declare, judged
// against this host (rebuild-client.ts, workstation/service/env-rebuild.ts), grouped in the run's order, every runnable
// entry ticked by default and each one can be unticked; a setup entry's commands are shown verbatim. 执行 runs what is
// ticked; the page reads the run every second while it goes, and at its end lists what did not work: the entries that
// failed and the health check's rows that need handling (settings/health-rows.ts, the 健康检查 page's own judgement).
import { useEffect, useMemo, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { usePoll } from '../poll.ts';
import { healthRows } from '../settings/health-rows.ts';
import { Button } from '../ui/index.ts';
import { itemStateText, rebuildCancel, rebuildGroups, rebuildRead, rebuildRun, resultStateText, runnable } from './rebuild-client.ts';
import type { RebuildItem, RebuildView } from './rebuild-client.ts';
import './rebuild.css';

export const REBUILD_TITLE = '重建环境';

export function RebuildPanel({ workspace, name, visible }: { workspace: string; name: string; visible: boolean }) {
  const [view, setView] = useState<RebuildView>();
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const running = view?.job?.state === 'running';

  // A new workspace starts from its own list, everything ticked.
  useEffect(() => {
    setView(undefined);
    setError('');
    setNote('');
    setUnticked(new Set());
  }, [workspace]);

  usePoll(async signal => {
    if (!visible) return;
    try {
      const read = await rebuildRead(workspace, signal);
      if (signal.aborted) return;
      setView(read);
      setError('');
    } catch (failure) {
      if (!signal.aborted) setError(errorText(failure));
    }
  }, running ? 1000 : undefined, [workspace, visible, running]);

  async function run() {
    if (!view) return;
    setBusy(true);
    setNote('');
    try {
      const skip = view.items.filter(item => runnable(item) && unticked.has(item.id)).map(item => item.id);
      setView(await rebuildRun(workspace, view.plan, skip));
    } catch (failure) {
      const code = (failure as { code?: string }).code;
      setNote(errorText(failure));
      // The list changed since it was shown: show the new one; nothing ran.
      if (code === 'plan-changed') {
        try { setView(await rebuildRead(workspace)); } catch { /* the next read says why */ }
      }
    } finally { setBusy(false); }
  }

  async function cancel() {
    setBusy(true);
    try {
      const job = await rebuildCancel();
      setView(current => current && job ? { ...current, job } : current);
      setView(await rebuildRead(workspace));
    } catch (failure) { setNote(errorText(failure)); } finally { setBusy(false); }
  }

  const toggle = (id: string, on: boolean) => setUnticked(current => {
    const next = new Set(current);
    if (on) next.delete(id);
    else next.add(id);
    return next;
  });

  const job = view?.job;
  const ticked = view ? view.items.filter(item => runnable(item) && !unticked.has(item.id)).length : 0;
  const failedHealth = useMemo(() => job?.health?.doctor || job?.health?.origins
    ? healthRows({ doctor: job.health.doctor, origins: job.health.origins }).filter(row => row.status === 'fail') : [], [job]);
  const failedItems = job?.results.filter(row => row.state === 'failed') ?? [];
  const repoErrors = view?.repos.filter(repo => repo.error) ?? [];
  const empty = view && !view.items.length && !repoErrors.length;

  const itemRow = (item: RebuildItem) => {
    const result = job?.results.find(row => row.id === item.id);
    const can = runnable(item);
    return <li key={item.id} className="rebuild-item" data-state={item.state}>
      <label className="rebuild-item-head">
        <input type="checkbox" checked={can && !unticked.has(item.id)} disabled={!can || running || busy}
          onChange={event => toggle(item.id, event.target.checked)} aria-label={item.label} />
        <span className="rebuild-item-label">{item.label}</span>
        <span className="rebuild-state" data-state={item.state}>{itemStateText[item.state]}</span>
        {result && result.state !== 'pending' && <span className="rebuild-result" data-state={result.state}>{resultStateText[result.state]}</span>}
      </label>
      {item.detail && <small className="rebuild-muted">{item.detail}</small>}
      {item.old && <small className="rebuild-muted">旧主机：{item.old}</small>}
      {item.repos.length > 0 && item.group !== 'clone' && <small className="rebuild-muted">声明于 {item.repos.join('、')}</small>}
      {item.command && <pre className="rebuild-command">{item.command}</pre>}
      {result?.message && result.state !== 'pending' && <small className={result.state === 'failed' ? 'rebuild-error' : 'rebuild-muted'}>{result.message}</small>}
    </li>;
  };

  return <main className="rebuild-page" aria-label={REBUILD_TITLE}>
    <header className="rebuild-head">
      <h1>{REBUILD_TITLE}</h1>
      <div className="rebuild-head-tools">
        {running ? <Button size="small" onClick={() => void cancel()} disabled={busy}>取消</Button>
          : <Button kind="primary" size="small" onClick={() => void run()} disabled={busy || !view || !ticked}>执行（{ticked} 项）</Button>}
      </div>
    </header>
    <p className="rebuild-muted">按「{name}」里各仓库自己的环境声明把这台主机的开发环境装齐：已有的跳过，缺的按顺序装，做完自动跑一次健康检查。列清单时不运行任何声明里的命令。</p>
    {error && <p className="rebuild-error" role="alert">{error}</p>}
    {note && <p className="rebuild-error" role="alert">{note}</p>}
    {!view && !error && <p className="rebuild-muted" role="status">正在读取清单…</p>}
    {view?.projectsError && <p className="rebuild-error">{view.projectsError}</p>}
    {repoErrors.map(repo => <p key={repo.name} className="rebuild-error">{repo.name}：{repo.error}</p>)}
    {view?.snapshot && <p className="rebuild-muted">旧主机快照：导入包 {view.snapshot.package}{view.snapshot.takenAt ? `（${view.snapshot.takenAt.slice(0, 16).replace('T', ' ')}）` : ''}</p>}
    {empty && <p className="rebuild-muted" role="status">这个工作空间的仓库都没有声明环境（.polyforge/environment.json 或 .mise.toml），没有要重建的。</p>}
    {job && job.state !== 'running' && <section className="rebuild-card rebuild-outcome" aria-label="结果">
      <h2>{job.state === 'done' ? '重建完成' : job.state === 'cancelled' ? '重建已取消' : '有没成功的项'}</h2>
      {job.cloned.length > 0 && <p className="rebuild-muted">新克隆了 {job.cloned.join('、')}：它们自己的声明这次没有执行，已列在下面，请再看一遍后执行。</p>}
      {failedItems.map(row => <p key={row.id} className="rebuild-error">{row.label}：{row.message ?? '失败'}</p>)}
      {job.healthError && <p className="rebuild-error">健康检查没能完成：{job.healthError}</p>}
      {failedHealth.length > 0 && <ul className="rebuild-health" aria-label="健康检查需要处理的行">
        {failedHealth.map(row => <li key={row.id}><strong>{row.title}</strong> {row.summary}</li>)}
      </ul>}
      {job.state === 'done' && !failedHealth.length && !job.healthError && <p className="rebuild-muted">健康检查没有需要处理的行。</p>}
    </section>}
    {view && rebuildGroups.map(([group, title]) => {
      const rows = view.items.filter(item => item.group === group);
      return rows.length ? <section key={group} className="rebuild-card" aria-label={title}>
        <h2>{title}</h2>
        <ul className="rebuild-items">{rows.map(itemRow)}</ul>
      </section> : null;
    })}
    {view && view.credentials.length > 0 && <section className="rebuild-card" aria-label="要自己登录或搬运的凭据">
      <h2>要自己登录或搬运的凭据</h2>
      <ul className="rebuild-items">{view.credentials.map(item => <li key={item.name} className="rebuild-item">
        <span className="rebuild-item-label">{item.name}</span><small className="rebuild-muted">{item.purpose}</small>
      </li>)}</ul>
    </section>}
    {job && job.log.length > 0 && <details className="rebuild-card rebuild-log">
      <summary>日志</summary>
      <pre>{job.log.join('\n')}</pre>
    </details>}
  </main>;
}
