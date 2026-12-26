import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { NativePrepared, NativeProgress } from '../shared/native-remote.ts';
import type { NativeRemoteBridge } from '../shared/native-remote-bridge.ts';
import { prepareRefresh } from './refresh-check.ts';
import './native-host-update-card.css';

// The steps of hostop upgrade in order; the bar moves with the step of the last event.
const steps = ['preflight', 'host-files', 'pause', 'stop', 'snapshot', 'select', 'migrate', 'start', 'publish', 'verify', 'commit'];
const stepText: Record<string, string> = { pause: '等待空闲', stop: '停止服务', snapshot: '备份数据', select: '切换版本', migrate: '迁移数据', start: '启动服务', verify: '正在确认新版本运行正常', commit: '完成' };
const done: Record<string, string> = { committed: '主机已更新。', 'rolled-back': '更新未完成，已回到原版本。', failed: '更新失败，请用电脑到主机管理查看。' };

/** What the bar shows: the package's download, then the operation's step and its position; no value while the download's total is unknown. */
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

/** What the closed sidebar's button says of the update, beside its dot; nothing once it is done and the page refreshed. */
const marks: Record<string, string> = { offer: '主机可更新', running: '主机更新中', waiting: '主机更新中', blocked: '主机已更新，请手动刷新', interrupted: '主机更新中断', failed: '主机更新失败', 'rolled-back': '主机更新未完成' };

/** The dot on the button that opens the sidebar while the card in it is out of sight. */
export function HostUpdateDot({ mark }: { mark: string }) {
  return <span className="host-update-dot" data-trouble={[marks.interrupted, marks.failed, marks['rolled-back']].includes(mark) || undefined} aria-hidden="true" />;
}

/** The host update card, afloat at the sidebar's foot: a newer host version waiting for the user's click, then that upgrade's progress. */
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
      <p className="native-host-update-summary" role="status">{terminal ?? progress.reason ?? bar.text}</p>
      {!terminal && bar.value === undefined && <progress aria-label="主机更新进度" />}
      {!terminal && bar.value !== undefined && <span className="native-host-update-progress" role="progressbar" aria-label="主机更新进度" aria-valuemin={0} aria-valuemax={1}
        aria-valuenow={bar.value} style={{ '--progress': bar.value } as CSSProperties} />}
      {refreshBlocked && <p className="native-host-update-status native-host-update-blocked" role="status">{refreshBlocked}</p>}
      {(terminal || refreshBlocked) && <div className="native-host-update-actions">
        {refreshBlocked && onRefresh && <button type="button" className="native-host-update-primary" onClick={onRefresh}>手动刷新</button>}
        {terminal && <button type="button" className="native-host-update-later" onClick={onLater}>关闭</button>}
      </div>}
    </section>;
  }
  if (starting) return <section className="native-host-update-card" aria-label="主机更新">
    <p role="status">正在启动…</p>
    <progress aria-label="主机更新进度" />
  </section>;
  const { version } = candidate!;
  return <section className="native-host-update-card" aria-label="主机有新版本">
    <h2>主机可更新</h2>
    <p className="native-host-update-summary">新版本：{version}</p>
    <p data-tone="warning">更新会重启主机服务</p>
    <p data-tone="muted">若中断请用电脑恢复。</p>
    {failed && <p className="native-host-update-status" role="status">{failed}</p>}
    <div className="native-host-update-actions">
      <button type="button" className="native-host-update-later" onClick={onLater}>稍后</button>
      <button type="button" className="native-host-update-primary" onClick={upgrade}>更新</button>
    </div>
  </section>;
}

const upgradeOp = (progress: NativeProgress | null | undefined) => progress?.op?.kind === 'upgrade';
const active = (progress: NativeProgress | null | undefined) => !!progress && upgradeOp(progress) && (progress.status === 'running' || progress.status === 'waiting');

type UpdateProps = { bridge: Pick<NativeRemoteBridge, 'update' | 'onUpdateChange'>; hostKey?: string; onMark?: (mark?: string) => void; reloadPage?: () => void };

/** Updates this page's own host: looks for a version on open and every 5 minutes, polls at the app's word of an update and every 2 s while running, reloads once after a tracked committed upgrade. */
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
    void bridge.update('poll').then(reply => {
      if (!current()) return;
      if (reply.ok && (active(reply.progress) || reply.progress?.interrupted)) applyProgress(reply.progress!, scope);
      else check();
    }, check);
    const timer = setInterval(check, 5 * 60_000);
    const unsubscribe = bridge.onUpdateChange?.(() => {
      if (!current() || pollBusyRef.current || refreshRequestedRef.current) return;
      pollBusyRef.current = true;
      void bridge.update('poll').then(reply => {
        if (!current()) return;
        pollBusyRef.current = false;
        if (!reply.ok || !reply.progress) return;
        // An update this page has not seen yet: it was open while the update ran, so its end refreshes the page too.
        if (reply.progress.op?.id !== opIdRef.current) {
          trackingRef.current = true; terminalRef.current = false; autoStoppedRef.current = false; opIdRef.current = '';
          setRefreshBlocked(undefined);
        }
        applyProgress(reply.progress, scope);
      }, () => { if (current()) pollBusyRef.current = false; });
    });
    return () => {
      live = false;
      unsubscribe?.();
      if (scopeRef.current === scope) scopeRef.current++;
      clearInterval(timer);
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
  return <NativeHostUpdateCard key={hostKey ?? ''} candidate={shown} progress={progress}
    refreshBlocked={refreshBlocked} onRefresh={() => void requestRefresh(scopeRef.current)} onLater={() => {
      if (progress) { setProgress(null); setCandidate(null); }
      else setHidden(candidate?.version);
    }} onUpgrade={async () => {
      const scope = scopeRef.current;
      // A late check must not clear the candidate needed for retry.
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
    }} />;
}
