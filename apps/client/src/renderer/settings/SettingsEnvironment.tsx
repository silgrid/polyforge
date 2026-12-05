import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../../shared/contract.ts';
import { onHostNotice } from '../../shared/page-stream.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { ConfirmDialog } from '../ui/index.ts';
import { InlineRadio } from './inline.tsx';
import { Button, Empty, Icon, SectionHead } from './ui.tsx';
import { fetchWithLogin } from '../host-login.ts';
import './settings-environment.css';

// The page's side of /api/host/env (workstation/service/host-env.ts): the host's language toolchains through mise. These
// shapes are the route's answers as the page reads them (host-env.ts builds them from its own job state), kept in step by
// client/test/settings-environment.spec.ts, which runs this page against the real route with a scripted mise.

type ToolId = 'node' | 'python' | 'go' | 'java' | 'rust';
type Action = 'install' | 'remove' | 'default';
type Mirror = 'china' | 'official';
type Choice = { version: string; label: string; recommended?: boolean };
type Installed = { version: string; active: boolean; requested?: string };
type Tool = { id: ToolId; label: string; choices: Choice[]; note?: string; mirror?: string; installed: Installed[]; configured?: string };
type Job = {
  id: string; action: Action; tool: ToolId; version: string; state: 'running' | 'done' | 'failed' | 'cancelled'; mirror: Mirror;
  elapsedMs: number; error?: string; detail?: string;
};
type Status = {
  available: boolean; issue?: string; mise?: string; mirror: Mirror; config: string; shims: string; tools: Tool[]; toolsError?: string;
  job?: Job & { log: string[]; from: number };
};
type Request = { action: 'cancel' } | { action: 'mirror'; mirror: Mirror } | { action: Action; tool: ToolId; version: string };

class EnvironmentError extends Error {
  readonly detail?: string;
  constructor(message: string, detail?: string) {
    super(message);
    this.detail = detail;
  }
}

const object = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const invalid = () => new EnvironmentError('主机返回了无效的开发环境状态。');
const toolIds = new Set(['node', 'python', 'go', 'java', 'rust']);
const actions = new Set(['install', 'remove', 'default']);
const jobStates = new Set(['running', 'done', 'failed', 'cancelled']);
const maxLog = 2000;
/** The versions the host accepts (host-env.ts validToolVersion). */
const versionPattern = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const customValue = '\u0000custom';

function readJob(value: unknown): Job | undefined {
  const job = object(value);
  if (!job || !text(job.id) || !actions.has(job.action as string) || !toolIds.has(job.tool as string) || !text(job.version) ||
      !jobStates.has(job.state as string) || (job.mirror !== 'china' && job.mirror !== 'official') || typeof job.elapsedMs !== 'number') return;
  return { id: job.id, action: job.action as Action, tool: job.tool as ToolId, version: job.version, state: job.state as Job['state'],
    mirror: job.mirror, elapsedMs: job.elapsedMs, ...(text(job.error) && { error: job.error }), ...(text(job.detail) && { detail: job.detail }) };
}

function readStatus(value: unknown): Status {
  const status = object(value);
  if (!status || typeof status.available !== 'boolean' || (status.mirror !== 'china' && status.mirror !== 'official') ||
      !text(status.config) || !text(status.shims) || !Array.isArray(status.tools)) throw invalid();
  const tools = status.tools.map(item => {
    const tool = object(item);
    if (!tool || !toolIds.has(tool.id as string) || !text(tool.label) || !Array.isArray(tool.choices) || !Array.isArray(tool.installed)) throw invalid();
    return {
      id: tool.id as ToolId, label: tool.label,
      choices: tool.choices.map(object).filter(choice => text(choice?.version) && text(choice?.label))
        .map(choice => ({ version: choice!.version as string, label: choice!.label as string, ...(choice!.recommended === true && { recommended: true }) })),
      installed: tool.installed.map(object).filter(row => text(row?.version))
        .map(row => ({ version: row!.version as string, active: row!.active === true, ...(text(row!.requested) && { requested: row!.requested }) })),
      ...(text(tool.note) && { note: tool.note }), ...(text(tool.mirror) && { mirror: tool.mirror }),
      ...(text(tool.configured) && { configured: tool.configured }),
    };
  });
  const job = readJob(status.job);
  const raw = object(status.job);
  return {
    available: status.available, mirror: status.mirror, config: status.config, shims: status.shims, tools,
    ...(text(status.issue) && { issue: status.issue }), ...(text(status.mise) && { mise: status.mise }),
    ...(text(status.toolsError) && { toolsError: status.toolsError }),
    ...(job && { job: { ...job, log: Array.isArray(raw?.log) ? raw.log.filter(text) : [], from: typeof raw?.from === 'number' ? raw.from : 0 } }),
  };
}

async function call(body?: Request, signal?: AbortSignal): Promise<Status> {
  let response: Response;
  try {
    response = await fetchWithLogin('/api/host/env', {
      method: body ? 'POST' : 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new EnvironmentError('无法连接主机，请重试。');
  }
  const data = object(await response.json().catch(() => undefined));
  if (!response.ok) {
    throw new EnvironmentError(text(data?.error) ? data.error : `主机请求失败（HTTP ${response.status}）。`, text(data?.detail) ? data.detail : undefined);
  }
  return readStatus(data);
}

function duration(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total} 秒` : `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}
const shortVersion = (version: string) => version.replace(/^temurin-/, '');
const verb = (action: Action) => action === 'install' ? '安装' : action === 'remove' ? '删除' : '设为默认';
const mirrorChoices = [{ value: 'china', label: '国内镜像' }, { value: 'official', label: '官方源' }];

/**
 * 设置 → 常规 → 开发环境: the shown host's Python, Node.js, Go, Java and Rust through mise (workstation/service/host-env.ts).
 * One operation runs on the host at a time and keeps running when the page closes; its log streams in (host-wide
 * `host-env` frames on the page's event stream, and the status read every 1.5 s while it runs). A host without mise
 * (an image before base image B) shows 「需要更新主机镜像」 and nothing can be changed.
 */
export function SettingsEnvironment({ enabled }: { enabled: boolean }) {
  const [status, setStatus] = useState<Status>();
  const [at, setAt] = useState(0);
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [failure, setFailure] = useState<{ reason: string; detail?: string }>();
  const [pending, setPending] = useState<string>();
  const [removing, setRemoving] = useState<{ tool: Tool; version: string }>();
  const [log, setLog] = useState<{ id: string; from: number; lines: string[] }>();
  const [, tick] = useState(0);
  const busy = useRef(false);
  const alive = useRef(true);
  const logRef = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  const reload = useRef<() => void>(() => {});

  function accept(next: Status) {
    setStatus(next);
    setAt(performance.now());
    if (next.job) setLog({ id: next.job.id, from: next.job.from, lines: next.job.log });
  }

  async function load(signal?: AbortSignal) {
    setReading(true);
    setReadError('');
    try {
      const next = await call(undefined, signal);
      if (!signal?.aborted && alive.current) accept(next);
    } catch (error) {
      if (!signal?.aborted && alive.current) setReadError(errorText(error));
    } finally {
      if (!signal?.aborted && alive.current) setReading(false);
    }
  }
  reload.current = () => void load();

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [enabled]);

  const job = status?.job;
  const runningId = job?.state === 'running' ? job.id : undefined;
  useEffect(() => {
    if (!enabled || !runningId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await call(undefined, controller.signal);
        if (!controller.signal.aborted && alive.current) accept(next);
      } catch { /* the next poll retries */ }
      if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1500);
    const clock = setInterval(() => tick(count => count + 1), 1000);
    return () => { controller.abort(); clearTimeout(timer); clearInterval(clock); };
  }, [enabled, runningId]);

  // The host's frames: new log lines in order are appended; a gap, another operation or an end reads the status again.
  useEffect(() => {
    if (!enabled) return;
    return onHostNotice(frame => {
      if (frame.type !== 'host-env') return;
      const frameJob = readJob(frame.job);
      const lines = Array.isArray(frame.lines) ? frame.lines.filter(text) : [];
      if (!frameJob || typeof frame.from !== 'number') return;
      let gap = false;
      setLog(current => {
        if (!current || current.id !== frameJob.id) { gap = true; return current; }
        const end = current.from + current.lines.length;
        if (frame.from as number > end) { gap = true; return current; }
        const fresh = lines.slice(end - (frame.from as number));
        if (!fresh.length) return current;
        const all = [...current.lines, ...fresh];
        const cut = Math.max(0, all.length - maxLog);
        return { id: current.id, from: current.from + cut, lines: all.slice(cut) };
      });
      setStatus(current => current?.job?.id === frameJob.id ? { ...current, job: { ...current.job, ...frameJob } } : current);
      if (gap || frameJob.state !== 'running') reload.current();
    });
  }, [enabled]);

  useLayoutEffect(() => {
    const element = logRef.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  }, [log]);

  async function run(request: Request, after?: () => void) {
    if (busy.current) return;
    busy.current = true;
    const key = request.action === 'cancel' || request.action === 'mirror' ? request.action : `${request.action}:${request.tool}:${request.version}`;
    setPending(key);
    setFailure(undefined);
    try {
      const next = await call(request);
      if (!alive.current) return;
      stick.current = true;
      accept(next);
    } catch (error) {
      if (!alive.current) return;
      setFailure({ reason: errorText(error), detail: error instanceof EnvironmentError ? error.detail : undefined });
    } finally {
      busy.current = false;
      if (alive.current) setPending(undefined);
      after?.();
    }
  }

  /**
   * 下载源 applies on change (InlineRadio): a refusal throws, so the choice goes back to the host's value and the reason
   * shows under it, and no check claims it saved.
   */
  async function setMirror(mirror: Mirror) {
    if (busy.current) throw new EnvironmentError('另一项操作仍在进行，请稍后再试。');
    busy.current = true;
    setPending('mirror');
    setFailure(undefined);
    try {
      const next = await call({ action: 'mirror', mirror });
      if (alive.current) accept(next);
    } finally {
      busy.current = false;
      if (alive.current) setPending(undefined);
    }
  }

  const running = job?.state === 'running';
  const locked = !enabled || !status?.available || running || Boolean(pending);
  const since = performance.now() - at;
  const jobTool = job && status?.tools.find(tool => tool.id === job.tool);
  const jobTitle = job && `${verb(job.action)} ${jobTool?.label ?? job.tool} ${shortVersion(job.version)}`;

  // The running or last operation, its log and its failure, shown under its language's row (where the click was).
  const panel = job && log?.id === job.id ? <div className="pf-settings-env-job" role="group" aria-label="操作进度" data-state={job.state}>
    <div className="pf-settings-env-job-head">
      <p role="status">{job.state === 'running' ? `正在${jobTitle}…` : job.state === 'done' ? `已${jobTitle}。`
        : job.state === 'cancelled' ? `已取消${jobTitle}。` : `${jobTitle} 失败。`}
        <span className="pf-settings-muted"> · {job.mirror === 'china' ? '国内镜像' : '官方源'} · 用时 {duration(job.elapsedMs + (running ? since : 0))}</span></p>
      {running && <Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消</Button>}
    </div>
    {job.state === 'failed' && job.error && <FailureReason failure={{ reason: job.error, detail: job.detail }} className="pf-settings-env-failure" alert />}
    <pre className="pf-settings-env-log" ref={logRef} role="log" aria-label="操作日志" tabIndex={0}
      onScroll={event => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}>{log.lines.join('\n')}</pre>
  </div> : undefined;

  return <section className="pf-settings-env" aria-label="开发环境">
    <SectionHead title="开发环境" actions={<Button size="small" icon={<Icon name="refresh" />} disabled={!enabled || reading || Boolean(pending)}
      onClick={() => { setFailure(undefined); void load(); }}>刷新</Button>} />
    <p className="pf-settings-muted">用 mise 在当前主机安装语言工具链，装在主机的数据卷上，更新主机镜像后仍在。
      {status && <> 默认版本写在 <code>{status.config}</code>，终端和 agent 通过 <code>{status.shims}</code> 使用。</>}</p>
    {!enabled && <Empty>未连接主机</Empty>}
    {readError && <FailureReason failure={{ reason: readError }} alert />}
    {status?.issue && <p className="pf-settings-env-issue" role="note">{status.issue}</p>}
    {status && <>
      {status.available && <InlineRadio label="下载源" className="pf-settings-row" value={status.mirror} options={mirrorChoices}
        disabled={!enabled || Boolean(pending)}
        onChange={value => setMirror(value as Mirror)}
        description={status.mirror === 'china' ? '国内镜像：Node.js 用 npmmirror，Go 用中科大（USTC），Python 用 npmmirror 的 python-build-standalone，Rust 用 rsproxy.cn；Java 没有国内镜像。'
          : '官方源：nodejs.org、dl.google.com、GitHub（Python、Java）、static.rust-lang.org。'} />}
      {status.toolsError && <p className="pf-settings-error" role="alert">{status.toolsError}</p>}
      <ul className="pf-settings-env-tools">
        {status.tools.map(tool => <ToolRow key={tool.id} tool={tool} job={job} locked={locked} pending={pending}
          panel={job?.tool === tool.id ? panel : undefined} onInstall={version => void run({ action: 'install', tool: tool.id, version })}
          onDefault={version => void run({ action: 'default', tool: tool.id, version })}
          onRemove={version => { setFailure(undefined); setRemoving({ tool, version }); }} />)}
      </ul>
      {status.mise && <p className="pf-settings-muted pf-settings-env-foot">mise {status.mise}</p>}
    </>}
    {failure && <FailureReason failure={failure} className="pf-settings-env-failure" alert />}
    {removing && <ConfirmDialog title={`删除 ${removing.tool.label} ${shortVersion(removing.version)}？`} danger busy={Boolean(pending)}
      message={removing.tool.installed.find(row => row.version === removing.version)?.active
        ? '这是当前的默认版本，删除后全局配置里不再有它，终端和 agent 用不到这个语言，需要时可重新安装。'
        : '删除这个版本的安装文件，需要时可重新安装。'}
      confirmLabel="删除" onCancel={() => setRemoving(undefined)}
      onConfirm={() => void run({ action: 'remove', tool: removing.tool.id, version: removing.version }, () => setRemoving(undefined))} />}
  </section>;
}

function ToolRow({ tool, job, locked, pending, panel, onInstall, onDefault, onRemove }: {
  tool: Tool; job?: Job; locked: boolean; pending?: string; panel?: ReactNode;
  onInstall: (version: string) => void; onDefault: (version: string) => void; onRemove: (version: string) => void;
}) {
  const recommended = tool.choices.find(choice => choice.recommended) ?? tool.choices[0];
  const [choice, setChoice] = useState(recommended?.version ?? customValue);
  const [custom, setCustom] = useState('');
  const version = choice === customValue ? custom.trim() : choice;
  const valid = versionPattern.test(version) && version !== 'system';
  const working = job?.state === 'running' && job.tool === tool.id;
  const active = tool.installed.find(row => row.active);
  const badge = working ? [job.action === 'remove' ? '正在删除' : '正在安装', 'blue']
    : active ? [`默认 ${shortVersion(active.version)}`, 'green'] : tool.installed.length ? ['已安装', 'green'] : ['未安装', undefined];
  const selectId = `pf-env-${tool.id}-version`;
  return <li className="pf-settings-env-tool" role="group" aria-label={tool.label}>
    <div className="pf-settings-env-tool-head">
      <strong>{tool.label}</strong>
      <span className="pf-settings-badge" data-tone={badge[1]} role="status">{badge[0]}</span>
    </div>
    {tool.installed.length > 0 && <ul className="pf-settings-env-installed" aria-label={`${tool.label} 已安装的版本`}>
      {tool.installed.map(row => <li key={row.version}>
        <code>{shortVersion(row.version)}</code>
        {row.active && <span className="pf-settings-muted">默认</span>}
        <span className="pf-settings-env-row-actions">
          {!row.active && <Button size="small" disabled={locked} onClick={() => onDefault(row.version)}
            aria-label={`将 ${tool.label} ${shortVersion(row.version)} 设为默认`}>设为默认</Button>}
          <Button size="small" disabled={locked} onClick={() => onRemove(row.version)}
            aria-label={`删除 ${tool.label} ${shortVersion(row.version)}`}>删除</Button>
        </span>
      </li>)}
    </ul>}
    <div className="pf-settings-env-install">
      <label htmlFor={selectId} className="pf-settings-sr">{tool.label} 版本</label>
      <select id={selectId} className="pf-inline-select" value={choice} disabled={locked} onChange={event => setChoice(event.target.value)}>
        {tool.choices.map(item => <option key={item.version} value={item.version}>{item.label}{item.recommended ? ' · 推荐' : ''}</option>)}
        <option value={customValue}>自定义版本…</option>
      </select>
      {choice === customValue && <input className="pf-settings-env-custom" aria-label={`${tool.label} 自定义版本`} value={custom}
        placeholder={tool.id === 'java' ? '例如 temurin-23' : tool.id === 'rust' ? '例如 1.97' : '例如 3.12.8'} maxLength={64}
        disabled={locked} onChange={event => setCustom(event.target.value)} spellCheck={false} />}
      <Button icon={<Icon name="download" />} disabled={locked || !valid} aria-busy={pending === `install:${tool.id}:${version}` || undefined}
        onClick={() => onInstall(version)} aria-label={`安装 ${tool.label}`}>安装</Button>
    </div>
    {choice === customValue && custom.trim() && !valid && <small className="pf-settings-error">版本只能含字母、数字和 . + - _。</small>}
    {tool.note && <small className="pf-settings-muted">{tool.note}</small>}
    {panel}
  </li>;
}
