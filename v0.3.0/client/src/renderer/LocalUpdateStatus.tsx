import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import type { LocalUpdatePhase, LocalWorkstationBridge } from '../shared/local-workstation-bridge.ts';
import { hostUpdatePhase, takeHostUpdateNotice, useHostUpdate } from './host-update.ts';
import { toast } from './ui/index.ts';
import './local-update-status.css';

/** The update's steps in order; installing (an image) takes the place of switching (a Bundle). */
const steps: readonly LocalUpdatePhase['step'][] = ['checking', 'downloading', 'switching', 'reloading'];
const position = (step: LocalUpdatePhase['step']) => (step === 'installing' ? steps.indexOf('switching') : steps.indexOf(step)) + 1;

/** The desktop client's bridge, present only on its own local workstation page (which signs in by itself). */
export function localBridge(): Partial<LocalWorkstationBridge> | undefined {
  return (window as Window & { polyforgeLocalWorkstation?: Partial<LocalWorkstationBridge> }).polyforgeLocalWorkstation;
}

/**
 * A local workstation update as its own page sees it: while it runs, a thin status strip under the toolbar with the
 * step and its progress; when it ends, a toast with the outcome (rolled back and failed as errors; a cancelled update
 * only clears the strip). Mount once per window. Without the bridge's update events (a browser, a remote host, or a
 * client whose main process does not send them) it shows the page's own host update (host-update.ts) the same way:
 * its strip while it runs, and the outcome that reloaded the page as a toast.
 */
export function LocalUpdateStatus() {
  const [phase, setPhase] = useState<LocalUpdatePhase>();
  const host = useHostUpdate();
  useEffect(() => {
    const notice = takeHostUpdateNotice();
    if (notice) toast(notice.message, notice.error ? { tone: 'error', durationMs: 8000 } : undefined);
  }, []);
  useEffect(() => {
    const bridge = localBridge();
    if (typeof bridge?.onUpdatePhase !== 'function' || typeof bridge.onUpdateResult !== 'function') return;
    const stopPhase = bridge.onUpdatePhase(setPhase);
    const stopResult = bridge.onUpdateResult(result => {
      setPhase(undefined);
      if (result.status === 'cancelled' || !result.message) return;
      const failed = result.status === 'failed' || result.status === 'rolled-back';
      toast(result.message, failed ? { tone: 'error', durationMs: 8000 } : undefined);
    });
    return () => { stopPhase(); stopResult(); };
  }, []);
  const shown = phase ?? (host.state === 'running' ? hostUpdatePhase(host) : undefined);
  if (!shown) return null;
  const done = position(shown.step);
  return <div className="local-update-status" role="status">
    <span>{shown.text}</span>
    <span className="local-update-progress" role="progressbar" aria-label={phase ? '本机更新进度' : '主机更新进度'} aria-valuemin={0}
      aria-valuemax={steps.length} aria-valuenow={done} style={{ '--progress': done / steps.length } as CSSProperties} />
  </div>;
}
