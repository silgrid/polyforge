import { useId, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { compareVersions } from '@polyforge/shared';
import { errorText } from '../../shared/contract.ts';
import { copyText } from '../clipboard.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { ConfirmDialog, ErrorDetail } from '../ui/index.ts';
import { InlineStatus, InlineSwitch } from './inline.tsx';
import { QrCode } from './QrCode.tsx';
import { HostError } from '../host-login.ts';
import { hostnamePattern, hostnameRule, remoteMoving, remoteReason, useHostRemote } from './remote-client.ts';
import type { HostRemote, HostRemoteRead, RemoteAction, RemoteJob, RemoteState } from './remote-client.ts';
import { Button, Empty, Icon, SectionHead } from './ui.tsx';
import './settings-remote.css';

/*
 * 设置 → 常规 → 对外访问: the shown host on the owner's own tailnet (Tailscale private mode), from GET/POST
 * /api/host/remote (remote-client.ts). One switch turns it on or off (off keeps the login); the card under it shows
 * each state of the route and what it takes: the login link and its QR code, the admin console, the HTTPS-enable link,
 * the address with its QR code. Opened through the tailnet address itself, 关闭 and 退出登录 first say they cut this
 * very page off.
 */

const stateBadge: Record<RemoteState, [string, string?]> = {
  unsupported: ['不可用'], off: ['已关闭'], installing: ['正在安装', 'blue'], starting: ['正在启动', 'blue'],
  'waiting-login': ['等待登录', 'blue'], 'waiting-approval': ['等待批准', 'amber'], 'waiting-https': ['等待开启 HTTPS', 'amber'],
  connected: ['已连接', 'green'], 'needs-reauth': ['需要重新登录', 'amber'], error: ['出错', 'red'],
};
/** States with their own 取消, or none at all: the switch waits. */
const switchWaits = new Set<RemoteState>(['unsupported', 'installing', 'starting', 'waiting-login', 'waiting-https']);
const disconnects = '将断开当前连接：你正经由 Tailscale 打开此页，确认后此页会失去连接，之后要从主机原来的地址打开。';

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
function duration(ms: number) {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total} 秒` : `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}

function jobText(job: RemoteJob) {
  const version = job.version ? ` ${job.version}` : '';
  if (job.step === 'restart') return job.version ? `正在用新版本 ${job.version} 重启 Tailscale…` : '正在用新版本重启 Tailscale…';
  if (job.kind === 'serve') return '已登录，正在把此主机发布到 tailnet…';
  if (job.kind === 'login') return job.step === 'login' ? '正在向 Tailscale 获取登录链接…' : '正在启动 Tailscale…';
  switch (job.step) {
    case 'resolve': return '正在查询 Tailscale 的最新版本…';
    case 'download': return `正在下载 Tailscale${version}${job.download
      ? `：${megabytes(job.download.received)}${job.download.total ? ` / ${megabytes(job.download.total)}` : ''}` : '…'}`;
    case 'verify': return `正在核对 Tailscale${version} 的签名和校验和…`;
    case 'extract': return `正在解压 Tailscale${version}…`;
    case 'check': return `正在检查 Tailscale${version}…`;
    default: return `正在${job.kind === 'update' ? '更新' : '安装'} Tailscale${version}…`;
  }
}

/** When the login lapses, and how soon: Tailscale's keys last 180 days unless the console turns expiry off. */
function expiryText(value: string): { text: string; soon: boolean } {
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return { text: value, soon: false };
  const pad = (number: number) => String(number).padStart(2, '0');
  const days = Math.floor((at.getTime() - Date.now()) / 86_400_000);
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  return { text: days < 0 ? `${date}（已过期）` : `${date}（还有 ${days} 天）`, soon: days < 14 };
}

/** The page was opened through the tailnet address: cutting the tailnet off cuts this page off too. */
function viaTailnet(address?: string) {
  if (location.hostname.endsWith('.ts.net')) return true;
  if (!address) return false;
  try {
    return new URL(address).origin === location.origin;
  } catch {
    return false;
  }
}

/**
 * The address QR's pointer to pairing: the 手机 block below (SettingsDevices.tsx) scrolled into view, the focus on its
 * 添加手机 when it offers one, else on the block itself (an old host, or a page that cannot pair, says why there).
 */
function pointToPairing() {
  const block = document.getElementById('settings-devices');
  if (!block) return;
  block.scrollIntoView({ block: 'start' });
  const add = [...block.querySelectorAll<HTMLButtonElement>('.pf-settings-section-head button')]
    .find(button => button.textContent === '添加手机' && !button.disabled);
  (add ?? block).focus({ preventScroll: true });
}

type Failure = { message: string; detail?: string };
type Confirming = 'disable' | 'logout';

export function SettingsRemote({ enabled }: { enabled: boolean }) {
  const read = useHostRemote(enabled);
  const remote = read.data;
  return <section className="pf-settings-remote" aria-label="对外访问">
    <SectionHead title="对外访问" actions={<Button size="small" icon={<Icon name="refresh" />} disabled={!enabled || read.loading}
      onClick={() => void read.refresh()}>刷新状态</Button>} />
    <p className="pf-settings-muted">经 Tailscale 在手机等设备上打开此主机，地址带 HTTPS 证书，不需要域名或服务器。</p>
    <p className="pf-settings-note" role="note">仅你自己的设备可访问：手机需安装 Tailscale 并登录同一账号。Tailscale 免费版仅限非商业用途。</p>
    {!enabled ? <Empty>未连接主机</Empty>
      : !remote ? <div className="pf-settings-read-state">
        {read.loading ? <p className="pf-settings-muted" role="status">正在读取对外访问状态…</p>
          : <><ErrorDetail className="pf-settings-error" detail={read.error?.detail}>{read.error?.message ?? '无法读取对外访问状态。'}</ErrorDetail>
            <Button onClick={() => void read.refresh()}>重试</Button></>}
      </div>
      : <RemoteCard remote={remote} read={read} />}
  </section>;
}

function RemoteCard({ remote, read }: { remote: HostRemote; read: HostRemoteRead }) {
  const [pending, setPending] = useState<RemoteAction['action']>();
  const [failure, setFailure] = useState<Failure>();
  const [confirming, setConfirming] = useState<Confirming>();
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState('');
  const [copied, setCopied] = useState('');
  const acting = useRef(false);
  const hostnameId = useId();
  const { state } = remote;
  // Never logged in: the hostname can still change (D3). After 「关闭」 the route keeps the login (D4).
  const firstUse = !remote.login && (state === 'off' || state === 'error');
  const hostname = draft ?? remote.hostname;
  const tailnetPage = viaTailnet(remote.address);
  const busy = Boolean(pending) || remoteMoving(remote);

  async function run(action: RemoteAction) {
    if (acting.current) return;
    acting.current = true;
    setPending(action.action);
    setFailure(undefined);
    setCopied('');
    try {
      await read.change(action);
      setConfirming(undefined);
    } catch (error) {
      setConfirming(undefined);
      // The host refused the name: say so under the field, where it is fixed.
      if (error instanceof HostError && error.code === 'tailscale-hostname-invalid' && firstUse) setInvalid(error.message);
      else setFailure(error instanceof HostError ? { message: error.message, detail: error.detail } : { message: errorText(error) });
    } finally {
      acting.current = false;
      setPending(undefined);
    }
  }

  function enable() {
    // As the route takes it: trimmed and lowercased, then checked.
    const name = hostname.trim().toLowerCase();
    if (firstUse && !hostnamePattern.test(name)) {
      setInvalid(hostnameRule);
      return;
    }
    setInvalid('');
    void run({ action: 'enable', hostname: firstUse ? name : remote.hostname });
  }

  function toggle(on: boolean) {
    if (on) return enable();
    setFailure(undefined);
    if (tailnetPage) setConfirming('disable');
    else void run({ action: 'disable' });
  }

  function copy(value: string, what: string) {
    void copyText(value).then(() => setCopied(`已复制${what}。`), () => setCopied(`无法复制，请手动选中${what}。`));
  }

  const [badge, tone] = remote.job?.kind === 'update' && state === 'installing' ? ['正在更新', 'blue'] : stateBadge[state];
  const checked = pending === 'enable' ? true : pending === 'disable' || pending === 'logout' ? false : remote.enabled;
  const switchBlocked = Boolean(pending) || switchWaits.has(state) || Boolean(remote.job);
  // Cancelling an update only stops its download; cancelling a start, login or serve stops Tailscale (the login is kept).
  const cancel = <div className="pf-settings-actions"><Button size="small" disabled={Boolean(pending)} onClick={() => void run({ action: 'cancel' })}>
    {pending === 'cancel' ? '正在取消…' : remote.job?.kind === 'update' ? '取消更新' : '取消并关闭'}</Button></div>;
  // The Mac app opens only Tailscale's login site in the browser (main/workstation-url.ts); an older app opens nothing,
  // so each link can be copied too, and the login link is also a QR code.
  const openLink = (url: string, label: string) => <span className="pf-settings-remote-link-line">
    <a className="desktop-button" data-kind="primary" data-size="small" href={url} target="_blank" rel="noreferrer noopener">{label}</a>
    <Button size="small" onClick={() => copy(url, '链接')}>复制链接</Button>
  </span>;
  // The reason beside a state that has its own words for it (unsupported, needs-reauth and error say it themselves).
  // Connected, it is an update that failed while the old version runs on; the host drops it after a while or the next action.
  const aside = remote.reason && state !== 'unsupported' && state !== 'needs-reauth' && state !== 'error'
    ? `${state === 'connected' ? '更新失败：' : ''}${remoteReason(remote.reason)}` : undefined;

  const hostnameField = <div className="pf-settings-remote-hostname">
    <label htmlFor={hostnameId} className="pf-inline-stack-label">主机名</label>
    <span className="pf-inline-control">
      <input id={hostnameId} className="pf-inline-input pf-inline-mono" value={hostname} spellCheck={false} autoComplete="off" maxLength={63}
        aria-invalid={invalid ? true : undefined} aria-describedby={`${hostnameId}-note`} readOnly={Boolean(pending)}
        onChange={event => { setDraft(event.target.value); setInvalid(''); }}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); enable(); } }} />
      <span className="pf-settings-muted pf-settings-remote-suffix">.你的 tailnet.ts.net</span>
    </span>
    {invalid && <p className="pf-settings-error pf-inline-error" role="alert">{invalid}</p>}
    <small id={`${hostnameId}-note`} className="pf-inline-description">
      主机名和 tailnet 名会写进公开的证书透明日志，不要含个人信息；登录后不再可改。</small>
  </div>;

  let body: ReactNode;
  switch (state) {
    case 'unsupported':
      body = <p className="pf-settings-muted">{remote.reason ? remoteReason(remote.reason) : '此主机暂不支持对外访问。'}</p>;
      break;
    case 'off':
      body = firstUse ? <>
        {hostnameField}
        <small className="pf-settings-muted">{remote.installed ? '打开后用你自己的 Tailscale 账号登录。'
          : '打开后先从 pkgs.tailscale.com 下载 Tailscale 并核对签名，再用你自己的 Tailscale 账号登录。'}</small>
      </> : <>
        <small className="pf-settings-muted">已关闭，登录保留。打开后直接连接，不需要重新登录。</small>
        <dl className="pf-settings-info pf-settings-remote-info">
          <dt>账号</dt><dd>{remote.login}</dd>
          {remote.address && <><dt>地址</dt><dd><code>{remote.address}</code>（关闭期间无法访问）</dd></>}
        </dl>
      </>;
      break;
    case 'installing':
    case 'starting': {
      const job = remote.job;
      const download = job?.step === 'download' ? job.download : undefined;
      body = <div className="pf-settings-remote-panel" role="group" aria-label={state === 'installing' ? 'Tailscale 安装进度' : 'Tailscale 启动进度'}>
        <p role="status">{job ? jobText(job) : state === 'installing' ? '正在安装 Tailscale…' : '正在启动 Tailscale…'}
          {job?.elapsedMs !== undefined && ` · 已用 ${duration(job.elapsedMs)}`}</p>
        {job?.step === 'download' && <div className="pf-settings-remote-bar" role="progressbar" aria-label="下载进度" aria-valuemin={0}
          aria-valuemax={100} aria-valuenow={download?.total ? Math.round(100 * download.received / download.total) : undefined}
          style={{ '--progress': download?.total ? download.received / download.total : 0 } as CSSProperties}
          data-indeterminate={!download?.total || undefined} />}
        {state === 'installing' && job?.kind !== 'update' && <small className="pf-settings-muted">装好后接着登录 Tailscale。</small>}
        {state === 'installing' && cancel}
      </div>;
      break;
    }
    case 'waiting-login':
      body = <div className="pf-settings-remote-panel" role="group" aria-label="Tailscale 登录">
        <p>用你自己的 Tailscale 账号登录。手机也要安装 Tailscale 并登录同一账号。</p>
        {remote.authUrl ? <div className="pf-settings-remote-scan">
          <QrCode className="pf-settings-remote-qr" value={remote.authUrl} label="Tailscale 登录链接的二维码" />
          <div className="pf-settings-remote-scan-text">
            {openLink(remote.authUrl, '打开登录链接')}
            <code className="pf-settings-remote-url">{remote.authUrl}</code>
            <small className="pf-settings-muted">也可以用手机扫码，在手机上登录。</small>
          </div>
        </div> : <p className="pf-settings-muted" role="status">正在向 Tailscale 获取登录链接…</p>}
        <p className="pf-settings-muted" role="status">等待你在 Tailscale 完成登录，完成后本页自动更新。</p>
        {cancel}
      </div>;
      break;
    case 'waiting-approval':
      body = <div className="pf-settings-remote-panel" role="group" aria-label="等待管理员批准">
        <p>此 tailnet 开启了设备审批：需要管理员在 Tailscale 管理台批准这台主机，批准后本页自动更新。</p>
        {remote.adminUrl && openLink(remote.adminUrl, '打开管理台')}
        {cancel}
      </div>;
      break;
    case 'waiting-https':
      body = <div className="pf-settings-remote-panel" role="group" aria-label="开启 HTTPS 证书">
        <p>此 tailnet 还没有开启 HTTPS 证书。打开下面的链接开启后，本页自动继续。</p>
        {remote.authUrl && <>
          {openLink(remote.authUrl, '开启 HTTPS 证书')}
          <code className="pf-settings-remote-url">{remote.authUrl}</code>
        </>}
        <small className="pf-settings-muted">开启后，主机名和 tailnet 名会写进公开的证书透明日志。</small>
        {cancel}
      </div>;
      break;
    case 'connected': {
      const expiry = remote.keyExpiry ? expiryText(remote.keyExpiry) : undefined;
      body = <div className="pf-settings-remote-connected">
        <dl className="pf-settings-info pf-settings-remote-info">
          {/* Text, not a link: the phone opens it (the QR code beside it); the Mac app opens no other address. */}
          <dt>地址</dt><dd className="pf-settings-remote-address">{remote.address ? <>
            <code>{remote.address}</code>
            <Button size="small" onClick={() => copy(remote.address!, '地址')}>复制地址</Button>
          </> : '正在读取…'}</dd>
          {remote.login && <><dt>账号</dt><dd>{remote.login}</dd></>}
          <dt>主机名</dt><dd><code>{remote.hostname}</code></dd>
          {expiry && <><dt>登录到期</dt><dd>{expiry.text}{expiry.soon &&
            <small className="pf-settings-muted">到期后需要重新登录；可在 Tailscale 管理台关闭这台设备的 key 过期。</small>}</dd></>}
        </dl>
        {remote.address && <figure className="pf-settings-remote-figure">
          <QrCode className="pf-settings-remote-qr" value={remote.address} label="此主机地址的二维码" />
          <figcaption>在手机浏览器中打开<span>（不是配对码）</span></figcaption>
        </figure>}
        {/* The owner scanned this QR with the Android app, which refused it (2026-12-03): the app pairs from 手机 → 添加手机. */}
        <p className="pf-settings-muted pf-settings-remote-pointer" role="note" aria-label="配对安卓 App">
          要在 Polyforge 安卓 App 里添加此主机，请用下方「手机」里的「<button type="button" className="pf-settings-remote-pointer-link"
            onClick={pointToPairing}>添加手机</button>」。</p>
      </div>;
      break;
    }
    case 'needs-reauth':
      body = <>
        <p>{remote.reason ? remoteReason(remote.reason) : '这台主机需要重新登录 Tailscale。'}</p>
        {remote.login && <dl className="pf-settings-info pf-settings-remote-info"><dt>账号</dt><dd>{remote.login}</dd></dl>}
      </>;
      break;
    case 'error':
      body = <>
        <FailureReason className="pf-settings-remote-failure"
          failure={{ reason: remote.reason ? remoteReason(remote.reason) : '对外访问出错。', ...(remote.detail ? { detail: remote.detail } : {}) }} />
        {firstUse && hostnameField}
      </>;
      break;
  }

  const action = state === 'needs-reauth' ? <Button kind="primary" icon={<Icon name="key" />} disabled={Boolean(pending)}
      onClick={() => void run({ action: 'relogin' })}>{pending === 'relogin' ? '正在重新登录…' : '重新登录'}</Button>
    : state === 'error' ? <Button kind="primary" disabled={Boolean(pending)} onClick={enable}>{pending === 'enable' ? '正在重试…' : '重试'}</Button>
    : state === 'connected' ? <Button disabled={Boolean(pending)} onClick={() => { setFailure(undefined); setConfirming('logout'); }}>
      {pending === 'logout' ? '正在退出…' : '退出登录'}</Button>
    : undefined;

  return <>
    <div className="pf-settings-remote-main" role="group" aria-label="Tailscale 连接">
      <div className="pf-settings-remote-head">
        <div className="pf-settings-remote-title">Tailscale
          <span className="pf-settings-badge" data-tone={tone} role="status">{badge}</span></div>
        <label className="pf-settings-remote-switch">
          <InlineStatus phase={pending === 'enable' || pending === 'disable' ? 'saving' : 'idle'} />
          <span className="pf-settings-muted">{checked ? '已开启' : '未开启'}</span>
          <input className="pf-settings-switch" type="checkbox" role="switch" aria-label="开启对外访问" checked={checked}
            disabled={switchBlocked} onChange={event => toggle(event.target.checked)} />
        </label>
      </div>
      {body}
      {aside && <FailureReason className="pf-settings-remote-failure" failure={{ reason: aside, ...(remote.detail ? { detail: remote.detail } : {}) }} />}
      {action && <div className="pf-settings-actions">{action}</div>}
    </div>
    {state !== 'unsupported' && <VersionRow remote={remote} busy={busy} pending={pending === 'update'} onUpdate={() => void run({ action: 'update' })} />}
    {state !== 'unsupported' && <InlineSwitch label="允许 tailnet 所有成员访问"
      description="默认只有此主机登录的 Tailscale 账号能访问；打开后 tailnet 里的其他成员也能打开登录页（仍需主机密码）。"
      checked={remote.allowTailnet} onChange={allowTailnet => read.change({ action: 'access', allowTailnet })} />}
    {copied && <p className="pf-settings-muted" role="status">{copied}</p>}
    {read.pollFailed && <p className="pf-settings-error" role="status">无法读取进度，正在重试。</p>}
    {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.message}</ErrorDetail>}
    {confirming === 'disable' && <ConfirmDialog title="关闭对外访问？" danger busy={pending === 'disable'} confirmLabel="关闭对外访问"
      message={<div className="pf-settings-remote-confirm"><p>{disconnects}</p><p>Tailscale 登录保留，再打开时直接连接。</p></div>}
      onCancel={() => setConfirming(undefined)} onConfirm={() => void run({ action: 'disable' })} />}
    {confirming === 'logout' && <ConfirmDialog title={`退出 Tailscale 账号${remote.login ? ` ${remote.login}` : ''}？`} danger
      busy={pending === 'logout'} confirmLabel="退出登录" onCancel={() => setConfirming(undefined)} onConfirm={() => void run({ action: 'logout' })}
      message={<div className="pf-settings-remote-confirm">
        {tailnetPage && <p>{disconnects}</p>}
        <p>这台主机会离开你的 tailnet，管理台里显示为已过期；再打开对外访问时需要重新登录。</p>
      </div>} />}
  </>;
}

/** The Tailscale build on the host: installed against the latest stable, 更新 by hand (D6), required below the minimum. */
function VersionRow({ remote, busy, pending, onUpdate }: { remote: HostRemote; busy: boolean; pending: boolean; onUpdate: () => void }) {
  const { installed, latest, minimum, job } = remote;
  const required = Boolean(installed && minimum && compareVersions(installed, minimum) < 0);
  const newer = Boolean(installed && latest && compareVersions(latest, installed) > 0);
  const [badge, tone] = job?.kind === 'update' ? ['正在更新', 'blue'] : job?.kind === 'install' ? ['正在安装', 'blue']
    : !installed ? ['未安装'] : required ? ['需要更新', 'amber'] : newer ? ['有新版本', 'blue'] : ['已是最新', 'green'];
  return <div className="pf-settings-remote-version" role="group" aria-label="Tailscale 版本">
    <div className="pf-settings-grow">
      <div className="pf-settings-remote-title">Tailscale 程序
        <span className="pf-settings-badge" data-tone={tone} role="status">{badge}</span></div>
      <small className="pf-settings-muted">{!installed ? '首次打开时从 pkgs.tailscale.com 下载，并核对签名和校验和。'
        : `已装 ${installed} · 最新 ${latest ?? '未知'}${required ? ` · 低于所需的 ${minimum}，请更新` : ''}`}</small>
    </div>
    {(newer || required) && !job && <div className="pf-settings-actions">
      <Button kind={required ? 'primary' : 'secondary'} icon={<Icon name="download" />} disabled={busy} onClick={onUpdate}>
        {pending ? '正在更新…' : latest ? `更新到 ${latest}` : '更新'}</Button>
    </div>}
  </div>;
}
