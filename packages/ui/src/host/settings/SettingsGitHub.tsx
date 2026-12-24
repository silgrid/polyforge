import { useEffect, useRef, useState } from 'react';
import { usePhone } from '@polyforge/ui/kit/browser';
import { errorText } from '@polyforge/contract';
import { copyText } from '@polyforge/ui/kit/browser';
import { countdown, formatDuration } from '@polyforge/ui/kit/browser';
import { ConfirmDialog, toast } from '@polyforge/ui/kit/components';
import { ErrorDetail } from '@polyforge/ui/kit/components';
import { connectionLost, HostError } from '@polyforge/ui/kit/browser';
import { usePoll } from '@polyforge/ui/kit/browser';
import { useNow } from '@polyforge/ui/kit/browser';
import { changeGitHub, githubDeviceUrl, readGitHub } from './github-client.ts';
import type { GitHubAction, GitHubJob, GitHubStatus } from './github-client.ts';
import { InlineStatus } from '@polyforge/ui/kit/components';
import type { InlinePhase } from '@polyforge/ui/kit/components';
import { Button, DownloadBar, Empty, Icon, installStepText, PageBody, ReadState, ScopeTag, SettingBlock, SettingRow, SettingsSection, StatusBadge } from '@polyforge/ui/kit/components';
import type { BadgeTone } from '@polyforge/ui/kit/components';
import './settings-github.css';
import { useReadAgain } from '@polyforge/ui/kit/browser';

const accountHelp = 'git 推送、gh 和工单步骤共用这次登录。';
const installSteps = new Set(['resolve', 'download', 'verify', 'extract', 'check']);

const installText = (job: GitHubJob) => installStepText('gh', job, '校验和');

type Failure = { message: string; detail?: string; localOnly: boolean };
/** 「退出 GitHub」 asked about: `localOnly` after GitHub could not revoke the token (sign out on this host only). */
type Confirming = { localOnly: boolean; failure?: Failure };

/**
 * 设置 › 主机 › Git 与 GitHub › GitHub 账号 and gh 命令行: the shown host's github.com login (an outside account) and its
 * gh (packages/host/src/github.ts).
 * Every button acts at once and says so in place; 「退出 GitHub」 asks first, and a failure stays in its dialog, which
 * then offers 「仅在此主机退出」 when GitHub could not revoke the token (CU8). A login runs on the host: closing the page
 * leaves it running, and the page that opens next shows its code again.
 */
export function SettingsGitHub({ connected, revision }: {
  connected: boolean;
  /** Each new one (the page's 「刷新」) asks GitHub again. */
  revision: number;
}) {
  const phone = usePhone();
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

  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void load(false));
  async function load(fresh: boolean, signal?: AbortSignal) {
    setReading(true);
    setReadError('');
    try {
      const next = await readGitHub(fresh, signal);
      if (!signal?.aborted) accept(next);
    } catch (error) {
      if (signal?.aborted) return;
      if (connectionLost(error)) lost();
      else setReadError(errorText(error));
    } finally {
      if (!signal?.aborted) setReading(false);
    }
  }

  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    void load(revision > 0, controller.signal);
    return () => controller.abort();
  }, [connected, revision]);

  const job = status?.job;
  const runningId = job?.state === 'running' ? job.id : undefined;
  const following = connected && Boolean(runningId);
  // The job's elapsed time moves on each second while it runs.
  useNow(1_000, following);
  usePoll(async signal => {
    try {
      const next = await readGitHub(false, signal);
      if (signal.aborted) return;
      setPollError(false);
      accept(next);
    } catch {
      if (!signal.aborted) setPollError(true);
    }
  }, following ? 1000 : undefined, [connected, runningId], false);
  // No poll retries once this ends: its failure stops showing.
  useEffect(() => () => setPollError(false), [connected, runningId]);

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
  const blocked = !connected || Boolean(status?.issue) || Boolean(pending) || running;
  const login = account && 'login' in account ? account.login : undefined;
  const ghBadge: [string, BadgeTone?] = installing ? ['正在安装', 'blue'] : gh?.state === 'outdated' ? ['版本过旧', 'amber']
    : gh?.state === 'broken' ? ['不可用', 'red'] : gh ? ['未安装'] : ['正在读取…'];
  const accountBadge: [string, BadgeTone?] = loggingIn ? ['正在登录', 'blue'] : account?.state === 'signed-in' ? ['已登录', 'green']
    : account?.state === 'error' ? ['需要处理', 'amber'] : gh?.state === 'ready' && !account ? ['正在读取…'] : ['未登录'];
  const refresh = <Button size="small" icon={<Icon name="refresh" />} disabled={!connected || reading || Boolean(pending)}
    onClick={() => { setFailure(undefined); void load(true); }}>刷新</Button>;

  return <PageBody><div className="pf-settings-github" role="region" aria-label="GitHub 授权">
    {!status && <SettingsSection id="account" title="GitHub 账号" className="pf-set-untitled" help={phone && accountHelp}
      actions={phone && <ScopeTag scope="account" />}>
      <SettingBlock>{connected ? <ReadState loading={reading || !readError} error={readError} what="GitHub 状态" onRetry={() => void load(true)} />
        : <Empty>未连接主机</Empty>}</SettingBlock>
    </SettingsSection>}
    {status && readError && <SettingBlock><ErrorDetail className="pf-settings-error">{readError}</ErrorDetail></SettingBlock>}
    {status?.issue && <SettingBlock><p className="pf-settings-error" role="note">{status.issue}</p></SettingBlock>}

    {status && <>
      <SettingsSection id="account" title="GitHub 账号" className="pf-set-untitled" actions={phone && <><ScopeTag scope="account" />{refresh}</>}>
        <div role="group" aria-label="GitHub 账号">
        <SettingRow label="账号" help={phone && accountHelp} error={account?.state === 'error' ? account.error : undefined}>
          {(phone || account?.state !== 'signed-in') && <span role="status"><StatusBadge label={accountBadge[0]} tone={accountBadge[1]} /></span>}
          {login && <strong title={account?.state === 'signed-in' ? `权限：${account.scopes.join('、') || '（无）'} · 凭据在 ${status.configDir}` : undefined}>{login}</strong>}
          {!loggingIn && account?.state !== 'signed-in' && !installing && <Button kind="primary" size="small" icon={<Icon name="key" />}
            disabled={blocked} onClick={() => void run({ action: 'login' })}>
            {account?.state === 'error' ? '重新登录' : gh?.state === 'ready' ? '登录 GitHub' : '安装 gh 并登录'}</Button>}
          {!loggingIn && login && <Button size="small" disabled={blocked} onClick={() => { setFailure(undefined); open({ localOnly: false }); }}>
            退出 GitHub</Button>}
        </SettingRow>
        {!account && gh?.state !== 'ready' && !running && <SettingBlock><p className="pf-settings-muted">登录时会先安装 gh。</p></SettingBlock>}
        {account?.state === 'signed-in' && <>
          {phone && <SettingRow label="权限范围">{account.scopes.length ? <span className="pf-settings-github-scopes">
            {account.scopes.map(scope => <code key={scope}>{scope}</code>)}</span> : '（无）'}</SettingRow>}
          {(phone || !account.git || gitPhase !== 'idle') && <SettingRow label="git 推送">
            <span>{account.git ? '已配置：git 的 HTTPS 凭据由 gh 提供' : '未配置'}</span>
            {!account.git && <Button size="small" disabled={blocked} onClick={() => void run({ action: 'setup-git' })}>配置 git 推送</Button>}
            <InlineStatus phase={gitPhase} />
          </SettingRow>}
          {phone && <SettingRow label="凭据位置"><code>{status.configDir}</code></SettingRow>}
        </>}
        </div>

        {loggingIn && job.step === 'authorize' && job.code && <SettingBlock><div className="pf-settings-panel pf-settings-github-device" role="group" aria-label="GitHub 设备码登录">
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
            在 GitHub 授权后本页自动更新{job.expiresInMs !== undefined && `，验证码还剩 ${countdown(job.expiresInMs - since)}`}。{copied && ` ${copied}`}
          </p>
          <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消登录</Button></div>
        </div></SettingBlock>}
        {loggingIn && job.step !== 'authorize' && <SettingBlock><div className="pf-settings-panel pf-settings-github-progress" role="group" aria-label="GitHub 登录进度">
          <p role="status">{job.step === 'configure' ? '已授权，正在配置 git 推送…' : '正在启动 gh 登录…'} · 已用 {formatDuration(job.elapsedMs + since)}</p>
          <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消登录</Button></div>
        </div></SettingBlock>}
        {job?.kind === 'login' && job.state === 'failed' && job.error && <SettingBlock><ErrorDetail className="pf-settings-error" detail={job.detail}>{job.error}</ErrorDetail></SettingBlock>}
        {job?.kind === 'login' && job.state === 'cancelled' && <SettingBlock><p className="pf-settings-muted" role="status">{job.error ?? '已取消登录。'}</p></SettingBlock>}
        {job?.state === 'done' && job.kind === 'login' && account?.state === 'signed-in' && <SettingBlock><p className="pf-settings-muted" role="status">
          已登录 GitHub{account.git ? '，git 推送已配置' : ''}。</p></SettingBlock>}
        {/* gh is a desktop's: a phone sees whether it works in 健康检查. */}
        {!phone && <div data-settings-section="gh">
          <div role="group" aria-label="gh 命令行"><SettingRow label="gh 命令行" error={gh?.state === 'broken' ? gh.error : undefined}>
            <span role="status" title={status.location}>{gh?.state === 'ready' ? <code>{gh.version}</code> : <StatusBadge label={ghBadge[0]} tone={ghBadge[1]} />}</span>
            {gh?.state === 'outdated' && <span className="pf-set-value">{`gh ${gh.version} 低于所需的 ${gh.minimum}，请更新。`}</span>}
            {gh?.state !== 'ready' && !installing && <Button size="small" icon={<Icon name="download" />} disabled={blocked}
              onClick={() => void run({ action: 'install' })}>{gh?.state === 'missing' ? '安装 gh' : '更新 gh'}</Button>}
          </SettingRow></div>
          {installing && <SettingBlock><div className="pf-settings-panel pf-settings-github-progress" role="group" aria-label="gh 安装进度">
            <p role="status">{installText(job)} · 已用 {formatDuration(job.elapsedMs + since)}</p>
            {job.step === 'download' && <DownloadBar download={job.download} />}
            {job.kind === 'login' && <small className="pf-settings-muted">装好后接着登录 GitHub。</small>}
            <div className="pf-settings-actions"><Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' })}>取消</Button></div>
          </div></SettingBlock>}
          {job?.kind === 'install' && job.state === 'failed' && job.error && <SettingBlock><ErrorDetail className="pf-settings-error" detail={job.detail}>{job.error}</ErrorDetail></SettingBlock>}
          {job?.kind === 'install' && job.state === 'cancelled' && <SettingBlock><p className="pf-settings-muted" role="status">{job.error ?? '已取消安装。'}</p></SettingBlock>}
        </div>}
      </SettingsSection>
    </>}
    {pollError && <SettingBlock><p className="pf-settings-error" role="status">无法读取进度，正在重试。</p></SettingBlock>}
    {failure && <SettingBlock><ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.message}</ErrorDetail></SettingBlock>}
    {confirming && <ConfirmDialog title={`退出 GitHub 账号 ${login ?? ''}？`} danger busy={pending === 'logout'}
      confirmLabel={confirming.localOnly ? '仅在此主机退出' : '退出 GitHub'} onCancel={close}
      onConfirm={() => void logout(confirming.localOnly)}
      message={<div className="pf-settings-confirm">
        <p>此主机上的 git 推送、gh 和工单步骤将不能再用这个账号。</p>
        {confirming.localOnly && <p>只删此主机上的登录，令牌不吊销。</p>}
        {confirming.failure && <ErrorDetail className="pf-settings-error" detail={confirming.failure.detail}>{confirming.failure.message}</ErrorDetail>}
      </div>} />}
  </div></PageBody>;
}
