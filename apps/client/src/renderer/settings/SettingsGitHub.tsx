import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { githubDeviceUrl } from '../../shared/client-app-bridge.ts';
import { errorText } from '../../shared/contract.ts';
import { copyText } from '../clipboard.ts';
import { ConfirmDialog } from '../ui/index.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { HostError } from '../host-login.ts';
import { changeGitHub, readGitHub } from './github-client.ts';
import type { GitHubAction, GitHubJob, GitHubStatus } from './github-client.ts';
import { InlineStatus } from './inline.tsx';
import type { InlinePhase } from './inline.tsx';
import { Button, Empty, Icon, SectionHead } from './ui.tsx';
import './settings-github.css';

const installSteps = new Set(['resolve', 'download', 'verify', 'extract', 'check']);
const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
function duration(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total} 秒` : `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}
function clock(ms: number) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function installText(job: GitHubJob) {
  const version = job.version ? ` ${job.version}` : '';
  switch (job.step) {
    case 'resolve': return '正在查询 gh 的最新版本…';
    case 'download': return `正在下载 gh${version}：${megabytes(job.download?.received ?? 0)}${job.download?.total ? ` / ${megabytes(job.download.total)}` : ''}`;
    case 'verify': return `正在核对 gh${version} 的校验和…`;
    case 'extract': return `正在解压 gh${version}…`;
    default: return `正在检查 gh${version}…`;
  }
}

type Failure = { message: string; detail?: string; localOnly: boolean };

/**
 * 设置 → 常规 → GitHub: the shown host's gh and its github.com login (workstation/service/github.ts). Every button acts
 * at once and says so in place; only 「退出登录」 asks first. A login runs on the host: closing the page leaves it
 * running, and the page that opens next shows its code again.
 */
export function SettingsGitHub({ enabled }: { enabled: boolean }) {
  const [status, setStatus] = useState<GitHubStatus>();
  // When the status arrived, so the elapsed time and the code's countdown run on without asking the host.
  const [at, setAt] = useState(0);
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [pollError, setPollError] = useState(false);
  const [failure, setFailure] = useState<Failure>();
  const [pending, setPending] = useState<GitHubAction['action']>();
  // The spinner and check of 「配置 git 推送」, the one action whose result shows in a row of its own.
  const [gitPhase, setGitPhase] = useState<InlinePhase>('idle');
  const [confirming, setConfirming] = useState(false);
  const [copied, setCopied] = useState('');
  const [, tick] = useState(0);
  const busy = useRef(false);
  const alive = useRef(true);
  const savedTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  function accept(next: GitHubStatus) {
    setStatus(next);
    setAt(performance.now());
  }

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimeout(savedTimer.current); };
  }, []);

  async function load(fresh: boolean, signal?: AbortSignal) {
    setReading(true);
    setReadError('');
    try {
      const next = await readGitHub(fresh, signal);
      if (!signal?.aborted) accept(next);
    } catch (error) {
      if (!signal?.aborted) setReadError(errorText(error));
    } finally {
      if (!signal?.aborted) setReading(false);
    }
  }

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [enabled]);

  const job = status?.job;
  const runningId = job?.state === 'running' ? job.id : undefined;
  useEffect(() => {
    if (!enabled || !runningId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const next = await readGitHub(false, controller.signal);
        if (controller.signal.aborted) return;
        setPollError(false);
        accept(next);
      } catch {
        if (controller.signal.aborted) return;
        setPollError(true);
      }
      timer = setTimeout(() => void poll(), 1000);
    }
    timer = setTimeout(() => void poll(), 1000);
    const clockTimer = setInterval(() => tick(count => count + 1), 1000);
    // No poll retries once this ends: its failure stops showing.
    return () => { controller.abort(); clearTimeout(timer); clearInterval(clockTimer); setPollError(false); };
  }, [enabled, runningId]);

  async function run(action: GitHubAction, after?: () => void) {
    if (busy.current) return;
    busy.current = true;
    setPending(action.action);
    setFailure(undefined);
    setCopied('');
    const git = action.action === 'setup-git';
    if (git) {
      clearTimeout(savedTimer.current);
      setGitPhase('saving');
    }
    try {
      const next = await changeGitHub(action);
      if (!alive.current) return;
      accept(next);
      if (git) {
        setGitPhase('saved');
        savedTimer.current = setTimeout(() => setGitPhase('idle'), 1600);
      }
      after?.();
    } catch (error) {
      if (!alive.current) return;
      if (git) setGitPhase('idle');
      after?.();
      setFailure(error instanceof HostError ? { message: error.message, detail: error.detail, localOnly: error.body.localOnly === true }
        : { message: errorText(error), localOnly: false });
    } finally {
      busy.current = false;
      if (alive.current) setPending(undefined);
    }
  }

  const since = performance.now() - at;
  const running = job?.state === 'running';
  const gh = status?.gh;
  const account = status?.account;
  const installing = running && installSteps.has(job.step);
  const loggingIn = running && job.kind === 'login' && !installing;
  const blocked = !enabled || Boolean(status?.issue) || Boolean(pending) || running;
  const login = account && 'login' in account ? account.login : undefined;
  const ghBadge = installing ? ['正在安装', 'blue'] : gh?.state === 'ready' ? ['已安装', 'green'] : gh?.state === 'outdated' ? ['版本过旧', 'amber']
    : gh?.state === 'broken' ? ['不可用', 'red'] : gh ? ['未安装', undefined] : ['正在读取…', undefined];
  const accountBadge = loggingIn ? ['正在登录', 'blue'] : account?.state === 'signed-in' ? ['已登录', 'green']
    : account?.state === 'error' ? ['需要处理', 'amber'] : gh?.state === 'ready' && !account ? ['正在读取…', undefined] : ['未登录', undefined];

  return <section className="pf-settings-github" aria-label="GitHub 授权">
    <SectionHead title="GitHub" actions={<Button size="small" icon={<Icon name="refresh" />} disabled={!enabled || reading || Boolean(pending)}
      onClick={() => { setFailure(undefined); void load(true); }}>刷新状态</Button>} />
    <p className="pf-settings-muted">在当前主机登录 GitHub 后，git 推送、gh 命令和 PR 直接可用；终端和工单步骤共用这份授权。每台主机各自登录。</p>
    {!enabled && <Empty>未连接主机</Empty>}
    {readError && <ErrorDetail>{readError}</ErrorDetail>}
    {status?.issue && <p className="pf-settings-error" role="note">{status.issue}</p>}

    {status && <>
      <div className="pf-settings-github-row" role="group" aria-label="gh 命令行">
        <div className="pf-settings-grow">
          <div className="pf-settings-github-title">gh 命令行
            <span className="pf-settings-badge" data-tone={ghBadge[1]} role="status">{ghBadge[0]}</span></div>
          <small className="pf-settings-muted">{gh?.state === 'ready' ? `gh ${gh.version} · ${status.location}`
            : gh?.state === 'outdated' ? `gh ${gh.version} 低于所需的 ${gh.minimum}，请更新。`
            : gh?.state === 'broken' ? gh.error
            : `用到时从 GitHub 官方 release 下载到 ${status.location}，并核对校验和。`}</small>
        </div>
        {gh?.state !== 'ready' && !installing && <div className="pf-settings-actions">
          <Button icon={<Icon name="download" />} disabled={blocked} onClick={() => void run({ action: 'install' })}>
            {gh?.state === 'missing' ? '安装 gh' : '更新 gh'}</Button>
        </div>}
      </div>

      {installing && <div className="pf-settings-github-progress" role="group" aria-label="gh 安装进度">
        <p role="status">{installText(job)} · 已用 {duration(job.elapsedMs + since)}</p>
        {job.step === 'download' && <div className="pf-settings-github-bar" role="progressbar" aria-label="下载进度" aria-valuemin={0}
          aria-valuemax={100} aria-valuenow={job.download?.total ? Math.round(100 * job.download.received / job.download.total) : undefined}
          style={{ '--progress': job.download?.total ? job.download.received / job.download.total : 0 } as CSSProperties} data-indeterminate={!job.download?.total || undefined} />}
        {job.kind === 'login' && <small className="pf-settings-muted">装好后接着登录 GitHub。</small>}
        <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消</Button></div>
      </div>}

      <div className="pf-settings-github-row" role="group" aria-label="GitHub 账号">
        <div className="pf-settings-grow">
          <div className="pf-settings-github-title">GitHub 账号
            <span className="pf-settings-badge" data-tone={accountBadge[1]} role="status">{accountBadge[0]}</span></div>
          {account?.state === 'signed-in' && <dl className="pf-settings-info pf-settings-github-info">
            <dt>账号</dt><dd><strong>{account.login}</strong></dd>
            <dt>权限范围</dt><dd>{account.scopes.length ? <span className="pf-settings-github-scopes">
              {account.scopes.map(scope => <code key={scope}>{scope}</code>)}</span> : '（无）'}</dd>
            <dt>git 推送</dt><dd className="pf-settings-github-git">
              {account.git ? '已配置：git 的 HTTPS 凭据由 gh 提供' : '未配置'}
              {!account.git && <Button size="small" disabled={blocked} onClick={() => void run({ action: 'setup-git' })}>配置 git 推送</Button>}
              <InlineStatus phase={gitPhase} />
            </dd>
            <dt>凭据位置</dt><dd><code>{status.configDir}</code></dd>
          </dl>}
          {account?.state === 'error' && <>
            {account.login && <p>账号 <strong>{account.login}</strong></p>}
            <p className="pf-settings-error" role="alert">{account.error}</p>
          </>}
          {!account && gh?.state !== 'ready' && !running && <small className="pf-settings-muted">登录时会先安装 gh。</small>}
        </div>
        {!loggingIn && <div className="pf-settings-actions">
          {account?.state !== 'signed-in' && !installing && <Button kind="primary" icon={<Icon name="key" />} disabled={blocked}
            onClick={() => void run({ action: 'login' })}>
            {account?.state === 'error' ? '重新登录' : gh?.state === 'ready' ? '登录 GitHub' : '安装 gh 并登录'}</Button>}
          {login && <Button disabled={blocked} onClick={() => { setFailure(undefined); setConfirming(true); }}>退出登录</Button>}
        </div>}
      </div>

      {loggingIn && job.step === 'authorize' && job.code && <div className="pf-settings-github-device" role="group" aria-label="GitHub 设备码登录">
        <p>在 GitHub 页面输入这个一次性验证码，并授权 GitHub CLI：</p>
        <div className="pf-settings-github-code-line">
          <output className="pf-settings-github-code" aria-label="一次性验证码">{job.code}</output>
          <Button size="small" onClick={() => void copyText(job.code!).then(() => setCopied('已复制验证码。'),
            () => setCopied('无法复制，请手动选中验证码。'))}>复制验证码</Button>
          {/* The Mac app opens this one address in the browser (main/index.ts); an older app opens nothing, so the address shows. */}
          <a className="desktop-button" data-kind="primary" data-size="small" href={githubDeviceUrl} target="_blank" rel="noreferrer noopener">
            打开 github.com/login/device</a>
        </div>
        <p className="pf-settings-muted" role="status">
          等待你在 GitHub 上授权，完成后本页自动更新。{job.expiresInMs !== undefined && ` 验证码还剩 ${clock(job.expiresInMs - since)} 有效。`}{copied && ` ${copied}`}
        </p>
        <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消登录</Button></div>
      </div>}
      {loggingIn && job.step !== 'authorize' && <div className="pf-settings-github-progress" role="group" aria-label="GitHub 登录进度">
        <p role="status">{job.step === 'configure' ? '已授权，正在配置 git 推送…' : '正在启动 gh 登录…'} · 已用 {duration(job.elapsedMs + since)}</p>
        <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消登录</Button></div>
      </div>}

      {job?.state === 'failed' && job.error && <ErrorDetail detail={job.detail}>{job.error}</ErrorDetail>}
      {job?.state === 'cancelled' && <p className="pf-settings-muted" role="status">{job.error ?? (job.kind === 'install' ? '已取消安装。' : '已取消登录。')}</p>}
      {job?.state === 'done' && job.kind === 'login' && account?.state === 'signed-in' && <p className="pf-settings-muted" role="status">
        已登录 GitHub{account.git ? '，git 推送已配置' : ''}。</p>}
    </>}
    {pollError && <p className="pf-settings-error" role="status">无法读取进度，正在重试。</p>}
    {failure && <ErrorDetail detail={failure.detail}>{failure.message}</ErrorDetail>}
    {failure?.localOnly && <div className="pf-settings-actions">
      <Button disabled={Boolean(pending)} onClick={() => void run({ action: 'logout', revoke: false })}>仅在本机退出（不吊销令牌）</Button>
    </div>}
    {confirming && <ConfirmDialog title={`退出 GitHub 账号 ${login ?? ''}？`} danger busy={pending === 'logout'}
      message="退出后，此主机上的 git 推送、gh 命令和工单步骤都不能再使用这个账号。" confirmLabel="退出登录"
      onCancel={() => setConfirming(false)} onConfirm={() => void run({ action: 'logout' }, () => setConfirming(false))} />}
  </section>;
}
