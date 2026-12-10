import { useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import { formatDuration } from '../format.ts';
import { connectionLost, HostError } from '../host-login.ts';
import { usePoll } from '../poll.ts';
import { ErrorDetail } from '../ui/ErrorDetail.tsx';
import { packageNamePattern, systemPackagesCall } from './health-client.ts';
import type { SystemPackagesJob, SystemPackagesRequest, SystemPackagesView } from './health-client.ts';
import { InlineRadio } from './inline.tsx';
import { InstallJobPanel, useInstallLogDismissed } from './InstallJobPanel.tsx';
import { Button, failureDetail, Icon, LearnMore, ReadState, Section, StatusBadge } from './ui.tsx';
import { useReadAgain } from '../after-outage.ts';

/*
 * 设置 › 主机 › 开发环境 › 系统软件包: Ubuntu packages apt installs into the shown host's container, from GET/POST
 * /api/host/system-packages (workstation/service/system-packages.ts). The host wants the default list (git, python3, …,
 * and gh), the owner's list and what its workspaces' repositories declare; each row says which. After the container is
 * rebuilt (an image upgrade, a reinstall) 全部重装 brings them back, and with 「主机启动后自动重装」 on (the default) the
 * host does so itself once it is up; until the default list is there it claims no work (「组件未装好」). Only a host that runs as root installs; another says how to switch.
 * 清单外的包 lists what a terminal or an agent installed with apt that the list lacks; 「加入清单」 puts them on it (no apt
 * runs). The job's panel is InstallJobPanel.tsx (folds when done, × closes it). Polled while a job runs; a host without
 * the route (404) predates it and shows nothing. 下载源 (国内镜像 or 官方源) applies on change and is also where 安装 Node.js
 * (设置 › Harness) downloads from.
 */

const stepText: Record<SystemPackagesJob['step'], string> = { configure: '修复上次中断的安装', update: '更新 Ubuntu 软件源', install: '安装' };
const maxNames = 32;
const mirrorChoices = [{ value: 'china', label: '国内镜像' }, { value: 'official', label: '官方源' }];

/** Where a row comes from: the default list, the owner's list, or the repositories that declare it. */
function sourceText(row: SystemPackagesView['packages'][number]): string {
  if (row.source === 'default') return '默认';
  const repos = row.repos?.length ? `仓库 ${row.repos.join('、')} 声明` : '';
  return row.source === 'list' ? `清单${repos ? `；${repos}` : ''}` : repos;
}

function jobTitle(job: SystemPackagesJob): string {
  const names = job.names.join('、');
  const what = job.action === 'reinstall' ? `重装 ${names}` : `安装 ${names}`;
  if (job.state === 'running') return `正在${what}（${stepText[job.step]}）…`;
  if (job.state === 'done') return `已${what}。`;
  if (job.state === 'cancelled') return `已取消${what}。`;
  return `${job.trigger === 'start' ? '启动后自动' : ''}${what} 失败。`;
}

/** The section on 开发环境; reads its own route (a failure stays in it). */
export function SettingsSystemPackages({ connected }: { connected: boolean }) {
  const [view, setView] = useState<SystemPackagesView>();
  const [readError, setReadError] = useState('');
  const [absent, setAbsent] = useState(false);
  const [pending, setPending] = useState<string>();
  const [failure, setFailure] = useState<{ reason: string; detail?: string }>();
  const [input, setInput] = useState('');
  const logClosed = useInstallLogDismissed(connected, 'systemPackages');

  // No answer is the connection bar's to say: the page keeps reading, and reads again once the connection is back.
  const lost = useReadAgain(() => void load());
  async function load(signal?: AbortSignal) {
    try {
      const next = await systemPackagesCall(undefined, signal);
      if (signal?.aborted) return;
      setView(next);
      setReadError('');
    } catch (error) {
      if (signal?.aborted) return;
      if (error instanceof HostError && error.status === 404) setAbsent(true);
      else if (connectionLost(error)) lost();
      else setReadError(errorText(error));
    }
  }
  const running = view?.job?.state === 'running';
  usePoll(signal => connected ? load(signal) : undefined, connected && running ? 1500 : undefined, [connected, running]);

  async function run(request: SystemPackagesRequest, key: string) {
    if (pending) return;
    setPending(key);
    setFailure(undefined);
    try {
      const next = await systemPackagesCall(request);
      setView(next);
      if (request.action === 'install') setInput('');
    } catch (error) {
      setFailure({ reason: errorText(error), detail: failureDetail(error) || undefined });
    } finally {
      setPending(undefined);
    }
  }

  /** 下载源 applies on change (InlineRadio): a refusal throws, so the choice goes back and the reason shows under it. */
  async function setMirror(mirror: 'china' | 'official') {
    setFailure(undefined);
    setView(await systemPackagesCall({ action: 'mirror', mirror }));
  }

  if (absent || !connected) return null;
  const names = [...new Set(input.trim().split(/\s+/).filter(Boolean))];
  const invalid = names.filter(name => !packageNamePattern.test(name));
  const valid = names.length > 0 && names.length <= maxNames && !invalid.length;
  const installs = view?.support === 'ok';
  const locked = !installs || running || Boolean(pending);
  const job = view?.job;

  return <Section title="系统软件包" scope="host" id="system-packages">
    <p className="pf-settings-help">用 apt 装进主机容器的 Ubuntu 软件包（例如 libssl-dev、pkg-config）。容器重建后（升级镜像、重装等）需要重装：清单记在此主机上。</p>
    {!view && <ReadState loading={!readError} error={readError} what="系统软件包" onRetry={() => void load()} />}
    {view && readError && <p className="pf-settings-error" role="status">无法读取系统软件包状态，正在重试。</p>}
    {view && view.support !== 'ok' && view.message && <p className="pf-settings-env-issue" role="note">{view.message}</p>}
    {view?.queryError && <p className="pf-settings-error" role="alert">{view.queryError}</p>}
    {view?.components && <p className="pf-settings-error" role="alert">{view.components.message}主机装好之前不领取工单。</p>}
    {view?.gh && !view.gh.ready && <p className="pf-settings-env-issue" role="note">默认列表里的 gh 没有装好：{view.gh.error ?? '原因见主机日志。'}</p>}
    {view?.declared?.filter(entry => 'error' in entry).map(entry => <p key={entry.repo} className="pf-settings-env-issue" role="note">
      {`仓库 ${entry.repo} 声明的系统软件包读不出来：${'error' in entry ? entry.error : ''}`}</p>)}
    {installs && <div className="pf-settings-row" role="group" aria-label="自动重装">
      <span className="pf-settings-row-label">主机启动后自动重装</span>
      <span className="pf-settings-row-control">
        <input className="pf-settings-switch" type="checkbox" role="switch" aria-label="主机启动后自动重装" checked={view.auto}
          disabled={Boolean(pending)} onChange={event => void run({ action: 'auto', on: event.target.checked }, 'auto')} />
      </span>
      <small className="pf-settings-help">主机启动后在后台装上默认列表、清单和仓库声明里缺的软件包；装不上会在健康检查里提示。</small>
    </div>}
    {view && <InlineRadio label="下载源" className="pf-settings-row" value={view.mirror} options={mirrorChoices}
      disabled={running || Boolean(pending)} onChange={value => setMirror(value as 'china' | 'official')}
      description={view.mirror === 'china' ? '国内镜像：Ubuntu 用中科大（USTC），Node.js 用 npmmirror。' : '官方源：archive.ubuntu.com（arm64 为 ports.ubuntu.com）与 nodejs.org。'} />}
    {installs && <div className="pf-settings-env-install">
      <label htmlFor="pf-system-packages-names" className="pf-settings-sr">软件包名</label>
      <input id="pf-system-packages-names" className="pf-settings-env-custom pf-settings-env-packages" value={input} maxLength={2048}
        placeholder="软件包名，空格分隔，例如 libssl-dev pkg-config" disabled={locked} spellCheck={false}
        onChange={event => setInput(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter' && valid && !locked) void run({ action: 'install', names }, 'install'); }} />
      <Button size="small" icon={<Icon name="download" />} disabled={locked || !valid} aria-busy={pending === 'install' || undefined}
        onClick={() => void run({ action: 'install', names }, 'install')}>安装</Button>
    </div>}
    {installs && invalid.length > 0 && <small className="pf-settings-error">
      {`${invalid.join('、')} 不是有效的软件包名：只能含小写字母、数字和 + - .，至少两个字符。`}</small>}
    {installs && names.length > maxNames && <small className="pf-settings-error">{`每次最多 ${maxNames} 个。`}</small>}
    {view && view.packages.length > 0 && <ul className="pf-settings-env-installed pf-settings-env-packages-list" aria-label="系统软件包清单">
      {view.packages.map(row => <li key={row.name} data-source={row.source}>
        <code>{row.name}</code>
        <span role="status"><StatusBadge label={row.installed ? `已装${row.version ? ` ${row.version}` : ''}` : '缺失'}
          tone={row.installed ? 'green' : 'amber'} /></span>
        <span className="pf-settings-muted">{sourceText(row)}</span>
        {row.source === 'list' && <span className="pf-settings-env-row-actions">
          <Button size="small" kind="plain" disabled={running || Boolean(pending)} aria-label={`把 ${row.name} 移出清单`}
            onClick={() => void run({ action: 'forget', name: row.name }, `forget:${row.name}`)}>移出清单</Button>
        </span>}
      </li>)}
    </ul>}
    {installs && view.unlisted && view.unlisted.length > 0 && <div className="pf-settings-panel pf-settings-env-unlisted" role="group" aria-label="清单外的包">
      <p>{`终端里用 apt 装过、清单里没有：${view.unlisted.join('、')}。容器重建后它们会没有；加入清单后会自动装回。`}</p>
      <Button size="small" disabled={running || Boolean(pending)} aria-busy={pending === 'adopt' || undefined}
        onClick={() => void run({ action: 'adopt', names: view.unlisted! }, 'adopt')}>加入清单</Button>
    </div>}
    {installs && view.missing.length > 0 && !running && <div className="pf-settings-actions">
      <Button size="small" disabled={Boolean(pending)} aria-busy={pending === 'reinstall' || undefined}
        onClick={() => void run({ action: 'reinstall' }, 'reinstall')}>全部重装</Button>
    </div>}
    {job && <InstallJobPanel label="系统软件包进度" logLabel="系统软件包日志" job={job} lines={job.log} closed={logClosed.closed}
      onDismiss={id => void logClosed.dismiss(id)}
      status={<>{jobTitle(job)}<span className="pf-settings-muted"> · 用时 {formatDuration(job.elapsedMs)}</span></>}
      actions={running && <Button size="small" disabled={pending === 'cancel'} onClick={() => void run({ action: 'cancel' }, 'cancel')}>取消</Button>}
      failure={job.state === 'failed' && job.error && <ErrorDetail className="pf-settings-error" detail={job.detail}>{job.error}</ErrorDetail>} />}
    {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.reason}</ErrorDetail>}
    <LearnMore>Ubuntu 软件源跟随「下载源」，由 apt 按 Ubuntu 的签名校验；「安装 Node.js」从同一个下载源取包，按 nodejs.org 的校验和核对。
      默认列表在主机程序里（git、openssh-client、curl、python3、unzip、build-essential、libatomic1，gh 由「Git 与 GitHub」的安装器装到 ~/.local/bin），仓库在 .polyforge/environment.json 的 systemPackages 里声明。
      只有以 root 运行的主机能安装；移出清单不会卸载，容器重建后就不再装回。</LearnMore>
  </Section>;
}
