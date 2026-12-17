import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { NativePrepared, NativeProgress } from '../shared/native-remote.ts';
import type { NativeRemoteBridge } from '../shared/native-remote-bridge.ts';
import './native-host-update-card.css';

// The steps of hostop upgrade in order; the bar moves with the step of the last event.
const steps = ['preflight', 'host-files', 'pause', 'stop', 'snapshot', 'select', 'migrate', 'start', 'publish', 'verify', 'commit'];
const stepText: Record<string, string> = {
  pause: '等待主机空闲', stop: '停止服务', snapshot: '备份数据', select: '切换版本', migrate: '迁移数据', start: '启动服务', verify: '验证', commit: '完成',
};
const done: Record<string, string> = { committed: '主机已更新。', 'rolled-back': '更新未完成，主机已回到原版本。', failed: '更新失败，请在主机管理里查看步骤。' };

/** What the bar shows for the operation's events: the step, its position, and the verification countdown. */
export function upgradeProgress(progress: NativeProgress): { text: string; value: number } {
  const last = progress.events.at(-1);
  const step = last?.step ?? 'preflight';
  if (step.startsWith('undo-') || step === 'cancel') return { text: '正在回到原版本…', value: 1 };
  const index = Math.max(0, steps.indexOf(step));
  const remaining = step === 'verify' && last?.ev === 'wait' ? /stable-ms-remaining=(\d+)/.exec(last.detail ?? '')?.[1] : undefined;
  const text = remaining !== undefined ? `验证中，还剩 ${Math.ceil(Number(remaining) / 1000)} 秒` : `${stepText[step] ?? '准备'}…`;
  return { text, value: (index + 1) / steps.length };
}

type Props = {
  candidate: NativePrepared | null; progress?: NativeProgress | null;
  onUpgrade: () => Promise<void>; onLater: () => void;
};

/** The lower-left card: a prepared host version waiting for the user's click, then that upgrade's progress. */
export function NativeHostUpdateCard({ candidate, progress, onUpgrade, onLater }: Props) {
  const inFlight = useRef(false);
  const [failed, setFailed] = useState<string>();
  if (!candidate && !progress) return null;
  const terminal = progress && done[progress.status];

  async function upgrade() {
    if (inFlight.current) return;
    inFlight.current = true;
    setFailed(undefined);
    try { await onUpgrade(); }
    catch (error) { setFailed(error instanceof Error && error.message ? error.message : '未能启动更新。'); }
    finally { inFlight.current = false; }
  }

  if (progress) {
    const bar = upgradeProgress(progress);
    return <section className="native-host-update-card" aria-label="主机更新">
      <h2>{terminal ? '主机更新' : '主机正在更新'}</h2>
      <p className="native-host-update-summary" role="status">{terminal ?? progress.reason ?? bar.text}</p>
      {!terminal && <span className="native-host-update-progress" role="progressbar" aria-label="主机更新进度" aria-valuemin={0} aria-valuemax={1}
        aria-valuenow={bar.value} style={{ '--progress': bar.value } as CSSProperties} />}
      {terminal && <div className="native-host-update-actions">
        <button type="button" className="native-host-update-later" onClick={onLater}>关闭</button>
      </div>}
    </section>;
  }
  const { version, source } = candidate!;
  return <section className="native-host-update-card" aria-label="主机有新版本">
    <h2>主机有新版本</h2>
    <p className="native-host-update-summary">主机有新版本 {version}（{source.channel === 'dev' ? '开发频道' : `${source.channel} 频道`}），点击更新。</p>
    <p className="native-host-update-status" role="status">{failed ?? ''}</p>
    <div className="native-host-update-actions">
      <button type="button" className="native-host-update-later" onClick={onLater}>稍后</button>
      <button type="button" className="native-host-update-primary" onClick={upgrade}>更新</button>
    </div>
  </section>;
}

const active = (progress: NativeProgress | null | undefined) => !!progress && !done[progress.status];

/**
 * Mounted on a host page of the desktop client: asks the main process to prepare an update of this page's own host when
 * the page opens and every 5 minutes (§6.3), polls every 2 s while an upgrade runs, and picks a running one up again
 * after the page reloads.
 */
export function NativeHostUpdate({ bridge }: { bridge: Pick<NativeRemoteBridge, 'update'> }) {
  const [candidate, setCandidate] = useState<NativePrepared | null>(null);
  const [progress, setProgress] = useState<NativeProgress | null>(null);
  const [hidden, setHidden] = useState<string>();
  const running = active(progress);
  useEffect(() => {
    let live = true;
    const check = () => void bridge.update('check').then(reply => { if (live && reply.ok) setCandidate(reply.prepared ?? null); }, () => {});
    void bridge.update('poll').then(reply => {
      if (live && reply.ok && active(reply.progress)) setProgress(reply.progress!);
      else check();
    }, check);
    const timer = setInterval(check, 5 * 60_000);
    return () => { live = false; clearInterval(timer); };
  }, [bridge]);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => void bridge.update('poll').then(reply => { if (reply.ok && reply.progress) setProgress(reply.progress); }, () => {}), 2_000);
    return () => clearInterval(timer);
  }, [bridge, running]);
  const shown = candidate && candidate.version !== hidden ? candidate : null;
  return <NativeHostUpdateCard candidate={shown} progress={progress} onLater={() => {
    if (progress) { setProgress(null); setCandidate(null); } else setHidden(candidate?.version);
  }} onUpgrade={async () => {
    const reply = await bridge.update('start');
    if (!reply.ok) {
      if (reply.code === 'cancelled') return;
      throw new Error(reply.message ?? '未能启动更新。');
    }
    setProgress({ status: 'running', events: [] });
  }} />;
}
