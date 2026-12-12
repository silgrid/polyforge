import { useEffect } from 'react';
import type { CSSProperties } from 'react';
import type { LocalUpdatePhase } from '../shared/local-workstation-bridge.ts';
import { hostUpdatePhase, takeHostUpdateNotice, useHostUpdate } from './host-update.ts';
import { toast } from './ui/index.ts';
import './local-update-status.css';

/** The update's steps in order. */
const steps: readonly LocalUpdatePhase['step'][] = ['checking', 'downloading', 'switching', 'reloading'];
const position = (step: LocalUpdatePhase['step']) => steps.indexOf(step) + 1;

/**
 * The page's own host update (host-update.ts): while it runs, a thin status strip under the toolbar with the step and
 * its progress; the outcome that reloaded the page as a toast. Mount once per window.
 */
export function LocalUpdateStatus() {
  const host = useHostUpdate();
  useEffect(() => {
    const notice = takeHostUpdateNotice();
    if (notice) toast(notice.message, notice.error ? { tone: 'error', durationMs: 8000 } : undefined);
  }, []);
  const shown = host.state === 'running' ? hostUpdatePhase(host) : undefined;
  if (!shown) return null;
  const done = position(shown.step);
  return <div className="local-update-status" role="status">
    <span>{shown.text}</span>
    <span className="local-update-progress" role="progressbar" aria-label="主机更新进度" aria-valuemin={0}
      aria-valuemax={steps.length} aria-valuenow={done} style={{ '--progress': done / steps.length } as CSSProperties} />
  </div>;
}
