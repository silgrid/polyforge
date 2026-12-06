// 开发环境's install logs (beta.1 #310, owner 12-06): one panel for 工具链 (SettingsEnvironment.tsx) and 系统软件包
// (SettingsSystemPackages.tsx). A running job shows its log open and follows its end (unless scrolled up); a job that
// went through folds to its one line with 「日志 ▸」; a failed or cancelled one stays open. × hides the job's panel
// for good: its id is kept in the host's saved UI state (/api/client-state, workstation/service/client-state.ts: opaque
// values per key, merged per key; the page's own store in client-state.ts leaves this key alone), so every window
// sees it closed, and the next job shows again. The host keeps the job as it was: 健康检查 still reads a failure.
// On a phone only the result line shows.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { hostJson } from '../host-login.ts';
import { usePhone } from '../mobile-shell.ts';
import { Button, Icon } from './ui.tsx';

export type InstallLogKind = 'systemPackages' | 'toolchain';
/** The host's saved UI state key: `{ systemPackages?: <job id>, toolchain?: <job id> }`, the job each panel's × closed. */
export const installLogKey = 'installLogDismissed';
const clientStatePath = '/api/client-state';
type Dismissed = Partial<Record<InstallLogKind, string>>;

function dismissedOf(state: unknown): Dismissed {
  const saved = state && typeof state === 'object' ? (state as Record<string, unknown>)[installLogKey] : undefined;
  if (!saved || typeof saved !== 'object') return {};
  const { systemPackages, toolchain } = saved as Record<string, unknown>;
  return { ...(typeof systemPackages === 'string' ? { systemPackages } : {}), ...(typeof toolchain === 'string' ? { toolchain } : {}) };
}

/** The job id this host's × closed for `kind` (undefined while unread or unreadable), and × itself. */
export function useInstallLogDismissed(connected: boolean, kind: InstallLogKind) {
  const [closed, setClosed] = useState<string>();
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    hostJson(clientStatePath, { signal: controller.signal })
      .then(data => setClosed(dismissedOf(data.state)[kind]), () => { /* unreadable: the panel shows */ });
    return () => controller.abort();
  }, [connected, kind]);
  async function dismiss(id: string) {
    setClosed(id);
    // The key holds both panels' ids: read it again just before writing so the other panel's × stays. A save that fails
    // leaves it closed here; the next open may show it once more.
    try {
      const current = dismissedOf((await hostJson(clientStatePath)).state);
      await hostJson(clientStatePath, { method: 'PATCH', body: { [installLogKey]: { ...current, [kind]: id } } });
    } catch { /* see above */ }
  }
  return { closed, dismiss };
}

/**
 * The panel: `status` is its one line (what, how far, how long), `actions` sit beside it while the job runs (取消),
 * `failure` shows under it when the job failed. Nothing when `closed` is this job's id.
 */
export function InstallJobPanel({ label, logLabel, job, status, actions, failure, lines, closed, onDismiss }: {
  label: string; logLabel: string; job: { id: string; state: 'running' | 'done' | 'failed' | 'cancelled' };
  status: ReactNode; actions?: ReactNode; failure?: ReactNode; lines: readonly string[]; closed?: string; onDismiss: (id: string) => void;
}) {
  const phone = usePhone();
  const [opened, setOpened] = useState<string>();
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const running = job.state === 'running';
  const folded = job.state === 'done' && opened !== job.id;
  useEffect(() => { stick.current = true; }, [job.id]);
  useLayoutEffect(() => {
    const element = logRef.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [lines, folded]);
  if (closed === job.id) return null;
  return <div className="pf-settings-panel pf-settings-env-job" role="group" aria-label={label} data-state={job.state}>
    <div className="pf-settings-env-job-head">
      <p role="status">{status}</p>
      <span className="pf-settings-env-job-actions">
        {actions}
        {!phone && job.state === 'done' && lines.length > 0 && <Button size="small" kind="plain" aria-expanded={!folded}
          onClick={() => setOpened(folded ? job.id : undefined)}>{folded ? '日志 ▸' : '日志 ▾'}</Button>}
        {!running && <Button size="small" kind="icon" icon={<Icon name="close" />} aria-label="关闭" title="关闭，之后不再显示这次的记录"
          onClick={() => onDismiss(job.id)} />}
      </span>
    </div>
    {!phone && failure}
    {!phone && !folded && lines.length > 0 && <pre className="pf-settings-env-log" ref={logRef} role="log" aria-label={logLabel} tabIndex={0}
      onScroll={event => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}>{lines.join('\n')}</pre>}
  </div>;
}
