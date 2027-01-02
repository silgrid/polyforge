import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { NativePrepared, NativeProgress } from '../shared/native-remote.ts';
import type { NativeRemoteBridge } from '../shared/native-remote-bridge.ts';
import { connectionRecoveries, subscribeConnection } from '@polyforge/ui/kit/browser';
import { Button } from '@polyforge/ui/kit/components';
import { hostReplaced } from './host-version.ts';
import { useRefreshAsk } from './refresh-ask.tsx';
import { prepareRefresh } from './refresh-check.ts';
import './native-host-update-card.css';

const steps = ['preflight', 'host-files', 'pause', 'stop', 'snapshot', 'select', 'migrate', 'start', 'publish', 'verify', 'commit'];
const stepText: Record<string, string> = { pause: '等正在同步、合并或发布的工单做完', stop: '停止服务', snapshot: '备份数据', select: '切换版本', migrate: '迁移数据', start: '启动服务', verify: '正在确认新版本运行正常', commit: '完成' };
const done: Record<string, string> = { committed: '主机已更新。', 'rolled-back': '更新未完成，已回到原版本。', failed: '更新失败，请在电脑上查看。' };

export function upgradeProgress(progress: NativeProgress): { text: string; value?: number } {
  if (progress.download) {
    const { received, total } = progress.download;
    return total ? { text: `正在下载 ${Math.floor(received / total * 100)}%`, value: received / total } : { text: '正在下载…' };
  }
  const last = progress.events.at(-1);
  const step = last?.step ?? 'preflight';
  if (step.startsWith('undo-') || step === 'cancel') return { text: '正在回退…', value: 1 };
  const index = Math.max(0, steps.indexOf(step));
  const text = `${stepText[step] ?? '准备'}…`;
  return { text, value: (index + 1) / steps.length };
}

type Props = { candidate: NativePrepared | null; progress?: NativeProgress | null; onUpgrade: () => Promise<void>; onLater: () => void; refreshBlocked?: string; onRefresh?: () => void };

const marks: Record<string, string> = { offer: '主机可更新', running: '主机更新中', waiting: '主机更新中', blocked: '主机已更新，请手动刷新', interrupted: '主机更新中断', failed: '主机更新失败', 'rolled-back': '主机更新未完成' };

export function HostUpdateDot({ mark }: { mark: string }) {
  return <span className="host-update-dot" data-trouble={[marks.interrupted, marks.failed, marks['rolled-back']].includes(mark) || undefined} aria-hidden="true" />;
}

export function NativeHostUpdateCard({ candidate, progress, onUpgrade, onLater, refreshBlocked, onRefresh }: Props) {
  const inFlight = useRef(false);
  const [starting, setStarting] = useState(false);
  const [failed, setFailed] = useState<string>();
  if (!candidate && !progress) return null;
  const terminal = progress && done[progress.status] && (progress.reason || done[progress.status]);

  async function upgrade() {
    if (inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    setFailed(undefined);
    try { await onUpgrade(); }
    catch (error) { setFailed(error instanceof Error && error.message ? error.message : '未能启动更新。'); }
    finally { inFlight.current = false; setStarting(false); }
  }

  if (progress) {
    const bar = upgradeProgress(progress);
    return <section className="native-host-update-card" aria-label="主机更新">
      <h2>{terminal ? '主机更新' : '更新中'}</h2>
      <div className="native-host-update-body">
        <div className="native-host-update-text">
          <p className="native-host-update-summary" role="status">{terminal ?? progress.reason ?? bar.text}</p>
          {!terminal && bar.value === undefined && <progress aria-label="主机更新进度" />}
          {!terminal && bar.value !== undefined && <span
            className="native-host-update-progress" role="progressbar" aria-label="主机更新进度"
            aria-valuemin={0} aria-valuemax={1} aria-valuenow={bar.value}
            style={{ '--progress': bar.value } as CSSProperties}
          />}
          {refreshBlocked && <p className="native-host-update-status native-host-update-blocked" role="status">{refreshBlocked}</p>}
        </div>
        {(terminal || refreshBlocked) && <div className="native-host-update-actions">
          {refreshBlocked && onRefresh && <Button size="small" kind="primary" onClick={onRefresh}>手动刷新</Button>}
          {terminal && <Button size="small" onClick={onLater}>关闭</Button>}
        </div>}
      </div>
    </section>;
  }
  if (starting) return <section className="native-host-update-card" aria-label="主机更新">
    <div className="native-host-update-text">
      <p role="status">正在启动…</p>
      <progress aria-label="主机更新进度" />
    </div>
  </section>;
  const { version } = candidate!;
  return <section className="native-host-update-card" aria-label="主机有新版本">
    <h2>主机可更新</h2>
    <div className="native-host-update-body">
      <div className="native-host-update-text">
        <p className="native-host-update-summary">新版本：{version}</p>
        <p className="native-host-update-warning">会重启主机，在做的会接着做</p>
        {failed && <p className="native-host-update-status" role="status">{failed}</p>}
      </div>
      <div className="native-host-update-actions">
        <Button size="small" onClick={onLater}>稍后</Button>
        <Button size="small" kind="primary" onClick={upgrade}>更新</Button>
      </div>
    </div>
  </section>;
}

const upgradeOp = (progress: NativeProgress | null | undefined) => progress?.op?.kind === 'upgrade';
const active = (progress: NativeProgress | null | undefined) => !!progress && upgradeOp(progress) && (progress.status === 'running' || progress.status === 'waiting');

type UpdateProps = { bridge: Pick<NativeRemoteBridge, 'update'>; hostKey?: string; onMark?: (mark?: string) => void; reloadPage?: () => void };

export function NativeHostUpdate({ bridge, hostKey, onMark, reloadPage = () => window.location.reload() }: UpdateProps) {
  const [candidate, setCandidate] = useState<NativePrepared | null>(null);
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [hidden, setHidden] = useState<string>();
  const [refreshBlocked, setRefreshBlocked] = useState<string>();
  const scopeRef = useRef(0);
  const trackingRef = useRef(false);
  const refreshRequestedRef = useRef(false);
  const refreshBusyRef = useRef(false);
  const autoStoppedRef = useRef(false);
  const terminalRef = useRef(false); const pollBusyRef = useRef(false); const checkRef = useRef<symbol | null>(null); const opIdRef = useRef('');
  const reloadRef = useRef(reloadPage);
  reloadRef.current = reloadPage;
  const { askRefresh, refreshDialog } = useRefreshAsk(reloadPage);
  const running = active(progress);

  async function requestRefresh(scope: number) {
    if (scope !== scopeRef.current || refreshRequestedRef.current || refreshBusyRef.current) return;
    refreshBusyRef.current = true;
    try {
      const result = await prepareRefresh();
      if (scope !== scopeRef.current) return;
      if (!result.ok) {
        autoStoppedRef.current = true;
        setRefreshBlocked(result.reason);
        return;
      }
      refreshRequestedRef.current = true;
      setRefreshBlocked(undefined);
      reloadRef.current();
    } catch {
      if (scope === scopeRef.current) {
        autoStoppedRef.current = true;
        setRefreshBlocked('无法准备刷新，请手动刷新。');
      }
    } finally {
      if (scope === scopeRef.current) refreshBusyRef.current = false;
    }
  }

  function applyProgress(next: NativeProgress, scope: number): boolean {
    if (scope !== scopeRef.current || refreshRequestedRef.current || terminalRef.current || !upgradeOp(next)) return false;
    if (opIdRef.current && next.op?.id && next.op.id !== opIdRef.current) return false;
    if (next.op?.id) opIdRef.current = next.op.id;
    const tracked = trackingRef.current;
    if (!done[next.status] && !active(next)) return false;
    if (active(next)) trackingRef.current = true;
    setProgress(next);
    if (done[next.status]) { terminalRef.current = true; trackingRef.current = false; if (next.status === 'committed' && tracked) void requestRefresh(scope); }
    return true;
  }

  useEffect(() => {
    const scope = ++scopeRef.current;
    let live = true;
    trackingRef.current = false;
    refreshRequestedRef.current = false;
    refreshBusyRef.current = false;
    autoStoppedRef.current = false;
    terminalRef.current = false; pollBusyRef.current = false; checkRef.current = null; opIdRef.current = '';
    setCandidate(null); setProgress(null); setHidden(undefined); setRefreshBlocked(undefined);
    const current = () => live && scope === scopeRef.current;
    const check = () => {
      if (!current() || checkRef.current) return;
      const token = Symbol();
      checkRef.current = token;
      void bridge.update('check').then(reply => {
        if (current() && checkRef.current === token && reply.ok) setCandidate(reply.prepared ?? null);
      }, () => {}).finally(() => { if (checkRef.current === token) checkRef.current = null; });
    };
    const look = (back: boolean) => Promise.all([bridge.update('poll'), hostReplaced().catch(() => false)]).then(([reply, replaced]) => {
      if (!current() || trackingRef.current) return;
      if (reply.ok && (active(reply.progress) || reply.progress?.interrupted)) {
        if (back) { terminalRef.current = false; autoStoppedRef.current = false; opIdRef.current = ''; setRefreshBlocked(undefined); }
        applyProgress(reply.progress!, scope);
      } else if (replaced) {
        setProgress({ status: 'committed', events: [] });
        void requestRefresh(scope);
      } else check();
    });
    look(false).catch(check);
    let recoveries = connectionRecoveries();
    const unsubscribe = subscribeConnection(() => {
      if (connectionRecoveries() === recoveries) return;
      recoveries = connectionRecoveries();
      look(true).catch(() => {});
    });
    const timer = setInterval(check, 5 * 60_000);
    return () => {
      live = false;
      if (scopeRef.current === scope) scopeRef.current++;
      clearInterval(timer);
      unsubscribe();
    };
  }, [bridge, hostKey]);

  useEffect(() => {
    if (!running) return;
    const scope = scopeRef.current;
    const drop = () => { if (scope === scopeRef.current && !terminalRef.current && !refreshRequestedRef.current) { trackingRef.current = false; setProgress(null); } };
    const timer = setInterval(() => {
      if (scope !== scopeRef.current || pollBusyRef.current || refreshRequestedRef.current || autoStoppedRef.current) return;
      pollBusyRef.current = true;
      void bridge.update('poll').then(reply => {
        if (scope !== scopeRef.current) return;
        pollBusyRef.current = false;
        if (!reply.ok) return;
        if (!reply.progress || !applyProgress(reply.progress, scope)) drop();
      }, () => { if (scope === scopeRef.current) pollBusyRef.current = false; });
    }, 2_000);
    return () => clearInterval(timer);
  }, [bridge, hostKey, running]);

  const shown = candidate && candidate.version !== hidden ? candidate : null;
  const mark = marks[progress ? progress.interrupted ? 'interrupted' : refreshBlocked ? 'blocked' : progress.status : shown ? 'offer' : ''];
  useEffect(() => { onMark?.(mark); return () => onMark?.(undefined); }, [onMark, mark]);
  return <><NativeHostUpdateCard key={hostKey ?? ''} candidate={shown} progress={progress}
    refreshBlocked={refreshBlocked} onRefresh={() => void askRefresh()} onLater={() => {
      if (progress) { setProgress(null); setCandidate(null); }
      else setHidden(candidate?.version);
    }} onUpgrade={async () => {
      const scope = scopeRef.current;
      checkRef.current = Symbol('start');
      let reply;
      try { reply = await bridge.update('start'); }
      finally { if (scope === scopeRef.current) checkRef.current = null; }
      if (scope !== scopeRef.current) return;
      if (!reply.ok) throw new Error(reply.message ?? '未能启动更新。');
      trackingRef.current = true; terminalRef.current = false; opIdRef.current = '';
      autoStoppedRef.current = false;
      setRefreshBlocked(undefined);
      setProgress({ status: 'running', events: [], op: { id: '', kind: 'upgrade' } });
    }} />{refreshDialog}</>;
}
