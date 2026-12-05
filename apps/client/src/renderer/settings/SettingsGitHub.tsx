import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { githubDeviceUrl } from '../../shared/client-app-bridge.ts';
import { errorText } from '../../shared/contract.ts';
import { copyText } from '../clipboard.ts';
import { ConfirmDialog, toast } from '../ui/index.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { HostError } from '../host-login.ts';
import { changeGitHub, readGitHub } from './github-client.ts';
import type { GitHubAction, GitHubJob, GitHubStatus } from './github-client.ts';
import { InlineStatus } from './inline.tsx';
import type { InlinePhase } from './inline.tsx';
import { Button, Empty, Icon, PageHead, ReadState, Row, Section, StatusBadge } from './ui.tsx';
import type { BadgeTone } from './ui.tsx';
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
/** 「退出 GitHub」 asked about: `localOnly` after GitHub could not revoke the token (sign out on this host only). */
type Confirming = { localOnly: boolean; failure?: Failure };

/**
 * 设置 › 主机 › GitHub: the shown host's github.com login (an outside account) and its gh (workstation/service/github.ts).
 * Every button acts at once and says so in place; 「退出 GitHub」 asks first, and a failure stays in its dialog, which
 * then offers 「仅在此主机退出」 when GitHub could not revoke the token (CU8). A login runs on the host: closing the page
 * leaves it running, and the page that opens next shows its code again.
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
  const [confirming, setConfirming] = useState<Confirming>();
  const asked = useRef<Confirming>(undefined);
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

  /** 「退出 GitHub」 confirmed: the dialog stays until it is done; a failure shows in it, or in a toast once it is closed. */
  async function logout(localOnly: boolean) {
    if (busy.current) return;
    busy.current = true;
    const shown = asked.current;
    setPending('logout');
    setFailure(undefined);
    try {
      accept(await changeGitHub({ action: 'logout', ...(localOnly && { revoke: false }) }));
      if (alive.current && asked.current === shown) close();
    } catch (error) {
      if (!alive.current) return;
      const failed = error instanceof HostError ? { message: error.message, detail: error.detail, localOnly: error.body.localOnly === true }
        : { message: errorText(error), localOnly: false };
      if (asked.current === shown) open({ localOnly: localOnly || failed.localOnly, failure: failed });
      else toast(failed.message, { tone: 'error', durationMs: 8000 });
    } finally {
      busy.current = false;
      if (alive.current) setPending(undefined);
    }
  }
  function open(next: Confirming) {
    asked.current = next;
    setConfirming(next);
  }
  function close() {
    asked.current = undefined;
    setConfirming(undefined);
  }

  const since = performance.now() - at;
  const running = job?.state === 'running';
  const gh = status?.gh;
  const account = status?.account;
  const installing = running && installSteps.has(job.step);
  const loggingIn = running && job.kind === 'login' && !installing;
  const blocked = !enabled || Boolean(status?.issue) || Boolean(pending) || running;
  const login = account && 'login' in account ? account.login : undefined;
  const ghBadge: [string, BadgeTone?] = installing ? ['正在安装', 'blue'] : gh?.state === 'ready' ? ['已安装', 'green'] : gh?.state === 'outdated' ? ['版本过旧', 'amber']
    : gh?.state === 'broken' ? ['不可用', 'red'] : gh ? ['未安装'] : ['正在读取…'];
  const accountBadge: [string, BadgeTone?] = loggingIn ? ['正在登录', 'blue'] : account?.state === 'signed-in' ? ['已登录', 'green']
    : account?.state === 'error' ? ['需要处理', 'amber'] : gh?.state === 'ready' && !account ? ['正在读取…'] : ['未登录'];
  const refresh = <Button size="small" icon={<Icon name="refresh" />} disabled={!enabled || reading || Boolean(pending)}
    onClick={() => { setFailure(undefined); void load(true); }}>刷新</Button>;

  return <section className="pf-settings-github" aria-label="GitHub 授权">
    <PageHead title="GitHub" description="在此主机登录 GitHub 后，git 推送、gh 和工单步骤共用这份授权。" />
    {!enabled && <Empty>未连接主机</Empty>}
    {enabled && !status && <ReadState loading={reading || !readError} error={readError} what="GitHub 状态"
      onRetry={() => void load(true)} />}
    {status && readError && <ErrorDetail className="pf-settings-error">{readError}</ErrorDetail>}
    {status?.issue && <p className="pf-settings-error" role="note">{status.issue}</p>}

    {status && <>
      <Section title="GitHub 账号" scope="account" actions={refresh}>
        <div role="group" aria-label="GitHub 账号">
        <Row label="账号" error={account?.state === 'error' ? account.error : undefined}>
          <span role="status"><StatusBadge label={accountBadge[0]} tone={accountBadge[1]} /></span>
          {login && <strong>{login}</strong>}
          {!loggingIn && account?.state !== 'signed-in' && !installing && <Button kind="primary" size="small" icon={<Icon name="key" />}
            disabled={blocked} onClick={() => void run({ action: 'login' })}>
            {account?.state === 'error' ? '重新登录' : gh?.state === 'ready' ? '登录 GitHub' : '安装 gh 并登录'}</Button>}
          {!loggingIn && login && <Button size="small" disabled={blocked} onClick={() => { setFailure(undefined); open({ localOnly: false }); }}>
            退出 GitHub</Button>}
        </Row>
        {!account && gh?.state !== 'ready' && !running && <small className="pf-settings-help">登录时会先安装 gh。</small>}
        {account?.state === 'signed-in' && <>
          <Row label="权限范围">{account.scopes.length ? <span className="pf-settings-github-scopes">
            {account.scopes.map(scope => <code key={scope}>{scope}</code>)}</span> : '（无）'}</Row>
          <Row label="git 推送">
            <span>{account.git ? '已配置：git 的 HTTPS 凭据由 gh 提供' : '未配置'}</span>
            {!account.git && <Button size="small" disabled={blocked} onClick={() => void run({ action: 'setup-git' })}>配置 git 推送</Button>}
            <InlineStatus phase={gitPhase} />
          </Row>
          <Row label="凭据位置"><code>{status.configDir}</code></Row>
        </>}
        </div>

        {loggingIn && job.step === 'authorize' && job.code && <div className="pf-settings-panel pf-settings-github-device" role="group" aria-label="GitHub 设备码登录">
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
            在 GitHub 授权后本页自动更新{job.expiresInMs !== undefined && `，验证码还剩 ${clock(job.expiresInMs - since)}`}。{copied && ` ${copied}`}
          </p>
          <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消登录</Button></div>
        </div>}
        {loggingIn && job.step !== 'authorize' && <div className="pf-settings-panel pf-settings-github-progress" role="group" aria-label="GitHub 登录进度">
          <p role="status">{job.step === 'configure' ? '已授权，正在配置 git 推送…' : '正在启动 gh 登录…'} · 已用 {duration(job.elapsedMs + since)}</p>
          <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消登录</Button></div>
        </div>}
        {job?.kind === 'login' && job.state === 'failed' && job.error && <ErrorDetail className="pf-settings-error" detail={job.detail}>{job.error}</ErrorDetail>}
        {job?.kind === 'login' && job.state === 'cancelled' && <p className="pf-settings-muted" role="status">{job.error ?? '已取消登录。'}</p>}
        {job?.state === 'done' && job.kind === 'login' && account?.state === 'signed-in' && <p className="pf-settings-muted" role="status">
          已登录 GitHub{account.git ? '，git 推送已配置' : ''}。</p>}
      </Section>

      <Section title="gh 命令行" scope="host">
        <div role="group" aria-label="gh 命令行"><Row label="gh" help={gh?.state === 'ready' ? `gh ${gh.version} · ${status.location}` : gh?.state === 'outdated' ? `gh ${gh.version} 低于所需的 ${gh.minimum}，请更新。`
          : gh?.state === 'broken' ? gh.error : `用到时从 GitHub 官方下载到 ${status.location}，并核对校验和。`}>
          <span role="status"><StatusBadge label={ghBadge[0]} tone={ghBadge[1]} /></span>
          {gh?.state !== 'ready' && !installing && <Button size="small" icon={<Icon name="download" />} disabled={blocked}
            onClick={() => void run({ action: 'install' })}>{gh?.state === 'missing' ? '安装 gh' : '更新 gh'}</Button>}
        </Row></div>
        {installing && <div className="pf-settings-panel pf-settings-github-progress" role="group" aria-label="gh 安装进度">
          <p role="status">{installText(job)} · 已用 {duration(job.elapsedMs + since)}</p>
          {job.step === 'download' && <div className="pf-settings-github-bar" role="progressbar" aria-label="下载进度" aria-valuemin={0}
            aria-valuemax={100} aria-valuenow={job.download?.total ? Math.round(100 * job.download.received / job.download.total) : undefined}
            style={{ '--progress': job.download?.total ? job.download.received / job.download.total : 0 } as CSSProperties} data-indeterminate={!job.download?.total || undefined} />}
          {job.kind === 'login' && <small className="pf-settings-muted">装好后接着登录 GitHub。</small>}
          <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消</Button></div>
        </div>}
        {job?.kind === 'install' && job.state === 'failed' && job.error && <ErrorDetail className="pf-settings-error" detail={job.detail}>{job.error}</ErrorDetail>}
        {job?.kind === 'install' && job.state === 'cancelled' && <p className="pf-settings-muted" role="status">{job.error ?? '已取消安装。'}</p>}
      </Section>
    </>}
    {pollError && <p className="pf-settings-error" role="status">无法读取进度，正在重试。</p>}
    {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.message}</ErrorDetail>}
    {confirming && <ConfirmDialog title={`退出 GitHub 账号 ${login ?? ''}？`} danger busy={pending === 'logout'}
      confirmLabel={confirming.localOnly ? '仅在此主机退出' : '退出 GitHub'} onCancel={close}
      onConfirm={() => void logout(confirming.localOnly)}
      message={<div className="pf-settings-confirm">
        <p>此主机上的 git 推送、gh 和工单步骤将不能再用这个账号。</p>
        {confirming.localOnly && <p>只删此主机上的登录，令牌不吊销。</p>}
        {confirming.failure && <ErrorDetail className="pf-settings-error" detail={confirming.failure.detail}>{confirming.failure.message}</ErrorDetail>}
      </div>} />}
  </section>;
}
