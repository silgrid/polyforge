import { useEffect, useRef, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { object } from '../../shared/wire.ts';
import { connectionLost, HostError, hostJson } from '../host-login.ts';
import { usePoll } from '../poll.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { Button, DownloadBar, failureDetail, installStepText, LearnMore, ReadState, Row, Section, StatusBadge } from './ui.tsx';
import type { BadgeTone, Download } from './ui.tsx';
import { useReadAgain } from '../after-outage.ts';

/*
 * 设置 › 主机 › 开发环境 › 容器引擎: Kiri on the shown host, from GET/POST /api/host/containers
 * (workstation/service/host-containers.ts). One switch turns it on (download, check and install the pinned package the
 * first time, then the launcher starts it) or off (the engine and its containers stop, images and data stay); while it
 * installs, its progress and 「取消」; a host that cannot run it says why. A host without the route (404) predates it.
 */

type State = 'unsupported' | 'off' | 'installing' | 'starting' | 'running' | 'error';
type Job = { step: string; version?: string; download?: Download; elapsedMs: number };
export type ContainersView = {
  state: State; enabled: boolean; pinned?: string; installed?: string; version?: string; socket: string; cli?: string; buildx?: string;
  job?: Job; reason?: string; message?: string; detail?: string;
};
type Action = 'enable' | 'disable' | 'cancel';

const states = new Set<State>(['unsupported', 'off', 'installing', 'starting', 'running', 'error']);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const moving = (state?: State) => state === 'installing' || state === 'starting';
const badges: Record<State, [string, BadgeTone?]> = {
  unsupported: ['不可用'], off: ['未开启'], installing: ['正在安装', 'blue'], starting: ['正在启动', 'blue'], running: ['运行中', 'green'],
  error: ['出错', 'red'],
};

/** The route's answer as the page reads it; throws on anything else. */
export function readContainers(value: unknown): ContainersView {
  const view = object(value);
  if (!view || !states.has(view.state as State) || typeof view.enabled !== 'boolean' || !text(view.socket)) {
    throw new Error('主机返回了无效的容器引擎状态。');
  }
  const job = object(view.job);
  const download = object(job?.download);
  const optional = (key: string) => text(view[key]) ? { [key]: view[key] as string } : {};
  return {
    state: view.state as State, enabled: view.enabled, socket: view.socket,
    ...optional('pinned'), ...optional('installed'), ...optional('version'), ...optional('cli'), ...optional('buildx'),
    ...optional('reason'), ...optional('message'), ...optional('detail'),
    ...(job && text(job.step) && typeof job.elapsedMs === 'number' ? { job: { step: job.step, elapsedMs: job.elapsedMs,
      ...(text(job.version) ? { version: job.version } : {}),
      ...(download && typeof download.received === 'number' ? { download: { received: download.received,
        ...(typeof download.total === 'number' ? { total: download.total } : {}) } } : {}) } } : {}),
  };
}

async function call(body?: { action: Action }, signal?: AbortSignal): Promise<ContainersView> {
  return readContainers(await hostJson('/api/host/containers', body ? { method: 'POST', body, signal } : { signal }));
}

/** The section on 开发环境; reads its own route (a failure stays in it) and polls while the engine installs or starts. */
export function SettingsContainers({ connected }: { connected: boolean }) {
  const [view, setView] = useState<ContainersView>();
  const [readError, setReadError] = useState('');
  const [absent, setAbsent] = useState(false);
  const [pending, setPending] = useState<Action>();
  const [failure, setFailure] = useState<{ reason: string; detail?: string }>();
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void load());
  async function load(signal?: AbortSignal) {
    try {
      const next = await call(undefined, signal);
      if (signal?.aborted || !alive.current) return;
      setView(next);
      setReadError('');
    } catch (error) {
      if (signal?.aborted || !alive.current) return;
      if (error instanceof HostError && error.status === 404) setAbsent(true);
      else if (connectionLost(error)) lost();
      else setReadError(errorText(error));
    }
  }
  usePoll(signal => connected ? load(signal) : undefined, connected && moving(view?.state) ? 1500 : undefined,
    [connected, moving(view?.state)]);

  async function run(action: Action) {
    if (pending) return;
    setPending(action);
    setFailure(undefined);
    try {
      const next = await call({ action });
      if (alive.current) setView(next);
    } catch (error) {
      if (alive.current) setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
    } finally {
      if (alive.current) setPending(undefined);
    }
  }

  if (absent || !connected) return null;
  const state = view?.state;
  const [label, tone] = state ? badges[state] : ['…'];
  // The switch shows the asked position at once, the host's once it answers.
  const on = pending === 'enable' ? true : pending === 'disable' ? false : view ? view.enabled || moving(state) : false;
  const blocked = !connected || !view || state === 'unsupported' || moving(state) || Boolean(pending);
  const progress = view?.job && installStepText('Kiri', view.job, ' sha256');

  return <Section title="容器引擎" scope="host" id="containers">
    <div className="pf-settings-row" role="group" aria-label="容器引擎开关">
      <span className="pf-settings-row-label">Kiri</span>
      <span className="pf-settings-row-control">
        <input className="pf-settings-switch" type="checkbox" role="switch" aria-label="开启容器引擎" checked={on} disabled={blocked}
          onChange={event => void run(event.target.checked ? 'enable' : 'disable')} />
        <span role="status"><StatusBadge label={state === 'running' && view?.version ? `${label} ${view.version}` : label} tone={tone} /></span>
      </span>
      <small className="pf-settings-help">在此主机里运行容器：终端和 agent 直接用 docker 与 docker buildx。</small>
    </div>
    {!view && connected && <ReadState loading={!readError} error={readError} what="容器引擎" onRetry={() => void load()} />}
    {view && readError && <p className="pf-settings-error" role="status">无法读取容器引擎状态，正在重试。</p>}
    {view?.job && <div className="pf-settings-panel" role="group" aria-label="容器引擎进度">
      <p role="status">{state === 'starting' ? '正在启动容器引擎…' : progress ?? '正在安装 Kiri…'}</p>
      {view.job.step === 'download' && <DownloadBar download={view.job.download} />}
      {state === 'installing' && <Button size="small" disabled={Boolean(pending)} onClick={() => void run('cancel')}>取消</Button>}
    </div>}
    {state === 'starting' && !view?.job && <p role="status">正在启动容器引擎…</p>}
    {state === 'unsupported' && view?.message && <p className="pf-settings-env-issue" role="note">{view.message}</p>}
    {state === 'error' && <ErrorDetail className="pf-settings-error" detail={view?.detail}>{view?.message ?? '容器引擎出错。'}</ErrorDetail>}
    {state === 'error' && view?.enabled && <div className="pf-settings-actions">
      <Button size="small" disabled={Boolean(pending)} onClick={() => void run('enable')}>{pending === 'enable' ? '正在重试…' : '重试'}</Button>
    </div>}
    {state === 'running' && <>
      {view?.cli && <Row label="docker"><code>{view.cli}</code></Row>}
      <Row label="引擎套接字"><code>{view?.socket}</code></Row>
    </>}
    {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.reason}</ErrorDetail>}
    <LearnMore>第一次开启时从 Kiri 的 GitHub 发布下载 Kiri{view?.pinned ? ` ${view.pinned}` : ''}（约 50 MB，按钉住的 sha256 校验）。
      关闭后引擎和它运行的容器停止，镜像与数据留在此主机上，再次开启即可继续使用。</LearnMore>
  </Section>;
}
