import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { compareVersions } from '@polyforge/shared';
import { errorText } from '../../shared/contract.ts';
import { copyText } from '../clipboard.ts';
import { formatDuration } from '../format.ts';
import { ConfirmDialog, ErrorDetail } from '../ui/index.ts';
import { InlineRefusal, InlineStatus, InlineSwitch, useInstant } from './inline.tsx';
import { QrCode } from './QrCode.tsx';
import { HostError } from '../host-login.ts';
import { usePhone } from '../mobile-shell.ts';
import { hostnamePattern, hostnameRule, remoteMoving, remoteReason, useHostRemote } from './remote-client.ts';
import type { HostRemote, HostRemoteRead, RemoteAction, RemoteJob, RemoteState } from './remote-client.ts';
import { Button, DownloadBar, Empty, Help, Icon, installStepText, LearnMore, PageHead, ReadState, Row, Section, StatusBadge } from './ui.tsx';
import type { BadgeTone } from './ui.tsx';
import { SETTINGS_TERMS } from './terms.ts';
import { SettingsDevices } from './SettingsDevices.tsx';
import './settings-remote.css';

/*
 * 设置 › 主机 › 对外访问: the shown host on the owner's own tailnet (Tailscale private mode), from GET/POST
 * /api/host/remote (remote-client.ts); phones are its 手机 section (owner 12-06; SettingsDevices.tsx). One switch turns it on or off (off keeps
 * the login), applied as every switch is (its ✓, back on a refusal); the panel under it shows each state of the route and
 * what it takes: the login link and its QR code, the admin console, the HTTPS-enable link, the address with its QR code.
 * Typing the hostname only keeps it: the switch turns access on (C10). Opened through the tailnet address itself, 关闭
 * and 「退出 Tailscale」 first say they cut this very page off.
 */

const stateBadge: Record<RemoteState, [string, BadgeTone?]> = {
  unsupported: ['不可用'], off: ['已关闭'], installing: ['正在安装', 'blue'], starting: ['正在启动', 'blue'],
  'waiting-login': ['等待登录', 'blue'], 'waiting-approval': ['等待批准', 'amber'], 'waiting-https': ['等待开启 HTTPS', 'amber'],
  connected: ['已连接', 'green'], 'needs-reauth': ['需要重新登录', 'amber'], error: ['出错', 'red'],
};
/** States with their own 取消, or none at all: the switch waits. */
const switchWaits = new Set<RemoteState>(['unsupported', 'installing', 'starting', 'waiting-login', 'waiting-https']);
const disconnects = '此页经 Tailscale 打开，确认后会断开。';


function jobText(job: RemoteJob) {
  const version = job.version ? ` ${job.version}` : '';
  if (job.step === 'restart') return job.version ? `正在用新版本 ${job.version} 重启 Tailscale…` : '正在用新版本重启 Tailscale…';
  if (job.kind === 'serve') return '已登录，正在把此主机发布到 tailnet…';
  if (job.kind === 'login') return job.step === 'login' ? '正在向 Tailscale 获取登录链接…' : '正在启动 Tailscale…';
  return installStepText('Tailscale', job, '签名和校验和') ?? `正在${job.kind === 'update' ? '更新' : '安装'} Tailscale${version}…`;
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

type Failure = { message: string; detail?: string };

/**
 * 设置 › 主机 › 对外访问 (owner 12-06, polyforge#314): one page of two sections, 'tailscale' (this host on the owner's
 * tailnet) and 'devices' (手机, SettingsDevices.tsx: adding a phone works with 对外访问 off too, over the page's own
 * address). The address QR's pointer to pairing goes to 手机's 添加手机 on this page, or to the section itself when this
 * page cannot add one (it says why).
 */
export function SettingsRemoteAccess({ connected }: { connected: boolean }) {
  const devices = useRef<HTMLElement>(null);
  function openPairing() {
    const section = devices.current;
    if (!section) return;
    const target = section.matches('[data-settings-target="pair"]') ? section
      : section.querySelector<HTMLElement>('[data-settings-target="pair"]') ?? section;
    target.scrollIntoView({ block: 'center' });
    target.focus({ preventScroll: true });
  }
  return <>
    <PageHead title="对外访问" description="经 Tailscale 在手机上打开此主机，自带 HTTPS；手机在这里添加。" />
    <SettingsRemote connected={connected} onOpenPairing={openPairing} />
    <SettingsDevices ref={devices} connected={connected} />
  </>;
}

/** 对外访问's Tailscale section. `onOpenPairing`: the address QR's pointer to pairing, 手机's 添加手机 (a desktop's only). */
function SettingsRemote({ connected, onOpenPairing }: { connected: boolean; onOpenPairing?: () => void }) {
  const read = useHostRemote(connected);
  const remote = read.data;
  return <section className="pf-settings-remote" aria-label="对外访问">
    {!connected ? <Section id="tailscale" title="Tailscale" scope="host"><Empty>未连接主机</Empty></Section>
      : !remote ? <Section id="tailscale" title="Tailscale" scope="host">
        <ReadState loading={read.loading} error={read.error?.message ?? '无法读取对外访问状态。'} detail={read.error?.detail}
          what="对外访问状态" onRetry={() => void read.refresh()} /></Section>
      : <RemoteCard remote={remote} read={read} onOpenPairing={onOpenPairing} />}
  </section>;
}

function RemoteCard({ remote, read, onOpenPairing }: { remote: HostRemote; read: HostRemoteRead; onOpenPairing?: () => void }) {
  const [pending, setPending] = useState<RemoteAction['action']>();
  const [failure, setFailure] = useState<Failure>();
  // 关闭 through the tailnet asks first (the switch waits for the answer); 「退出 Tailscale」 always does.
  const [asking, setAsking] = useState<{ answer: (yes: boolean) => void }>();
  const [loggingOut, setLoggingOut] = useState<{ failure?: Failure }>();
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
  // What the confirm dialogs say this page loses: on a phone, the phone itself (owner Q1).
  const phone = usePhone();
  const cutOff = phone ? SETTINGS_TERMS.phoneCutOff : disconnects;
  const busy = Boolean(pending) || remoteMoving(remote);

  /** One action at a time; a refusal throws with what to say (the hostname's goes under its field). */
  async function act(action: RemoteAction) {
    if (acting.current) throw new Error('主机正在进行另一项操作，请稍后再试。');
    acting.current = true;
    setPending(action.action);
    setFailure(undefined);
    setCopied('');
    try {
      await read.change(action);
    } catch (error) {
      // The host refused the name: say so under the field, where it is fixed.
      if (error instanceof HostError && error.code === 'tailscale-hostname-invalid' && firstUse) {
        setInvalid(error.message);
        throw new InlineRefusal('');
      }
      throw error;
    } finally {
      acting.current = false;
      setPending(undefined);
    }
  }

  /** A button's action: its refusal under the panel. */
  async function run(action: RemoteAction) {
    try { await act(action); }
    catch (error) { if (!(error instanceof InlineRefusal)) setFailure(failureOf(error)); }
  }

  /** The switch: on with the hostname typed (first use), off after asking when this page goes through the tailnet. */
  async function toggle(on: boolean) {
    if (on) {
      // As the route takes it: trimmed and lowercased, then checked.
      const name = hostname.trim().toLowerCase();
      if (firstUse && !hostnamePattern.test(name)) {
        setInvalid(hostnameRule);
        throw new InlineRefusal('');
      }
      setInvalid('');
      return switched({ action: 'enable', hostname: firstUse ? name : remote.hostname });
    }
    if (tailnetPage) {
      const yes = await new Promise<boolean>(answer => setAsking({ answer }));
      setAsking(undefined);
      if (!yes) throw new InlineRefusal('');
    }
    return switched({ action: 'disable' });
  }
  /** The switch's own refusal says why under the panel with its detail; the switch goes back without a line of its own. */
  async function switched(action: RemoteAction) {
    try { await act(action); }
    catch (error) {
      if (!(error instanceof InlineRefusal)) setFailure(failureOf(error));
      throw new InlineRefusal('');
    }
  }

  /** 「退出 Tailscale」 confirmed: a failure stays in its dialog (CU8). */
  async function logout() {
    try {
      await act({ action: 'logout' });
      setLoggingOut(undefined);
    } catch (error) {
      setLoggingOut(current => current && { failure: failureOf(error) });
    }
  }

  function copy(value: string, what: string) {
    void copyText(value).then(() => setCopied(`已复制${what}。`), () => setCopied(`无法复制，请手动选中${what}。`));
  }

  const [badge, tone] = remote.job?.kind === 'update' && state === 'installing' ? ['正在更新', 'blue' as const] : stateBadge[state];
  const switchBlocked = Boolean(pending) || switchWaits.has(state) || Boolean(remote.job);
  const access = useInstant(remote.enabled, toggle);
  // Cancelling an update only stops its download; cancelling a start, login or serve stops Tailscale (the login is kept).
  const cancel = <div className="pf-settings-actions"><Button size="small" disabled={Boolean(pending)} onClick={() => void run({ action: 'cancel' })}>
    {pending === 'cancel' ? '正在取消…' : remote.job?.kind === 'update' ? '取消更新' : '取消并关闭'}</Button></div>;
  // The Mac app opens only Tailscale's login site in the browser (main/workstation-url.ts); an older app opens nothing,
  // so each link can be copied too (named for what it is, K24), and the login link is also a QR code.
  const openLink = (url: string, label: string, what: string) => <span className="pf-settings-remote-link-line">
    <a className="desktop-button" data-kind="primary" data-size="small" href={url} target="_blank" rel="noreferrer noopener">{label}</a>
    <Button size="small" onClick={() => copy(url, what)}>复制{what}</Button>
  </span>;
  // The reason beside a state that has its own words for it (unsupported, needs-reauth and error say it themselves).
  // Connected, it is an update that failed while the old version runs on; the host drops it after a while or the next action.
  const aside = remote.reason && state !== 'unsupported' && state !== 'needs-reauth' && state !== 'error'
    ? `${state === 'connected' ? '更新失败：' : ''}${remoteReason(remote.reason)}` : undefined;

  const hostnameField = <div className="pf-settings-row pf-settings-remote-hostname">
    <label htmlFor={hostnameId} className="pf-settings-row-label">主机名</label>
    <span className="pf-settings-row-control pf-inline-control">
      <input id={hostnameId} className="pf-inline-input pf-inline-mono" value={hostname} spellCheck={false} autoComplete="off" maxLength={63}
        aria-invalid={invalid ? true : undefined} aria-describedby={`${hostnameId}-note`} readOnly={Boolean(pending)}
        onChange={event => { setDraft(event.target.value); setInvalid(''); }}
        // Enter keeps the name only: the switch turns access on (X-4).
        onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }} />
      <span className="pf-settings-muted pf-settings-remote-suffix">.你的 tailnet.ts.net</span>
      {invalid && <span className="pf-settings-error" role="alert">{invalid}</span>}
    </span>
    <small id={`${hostnameId}-note`} className="pf-settings-help">主机名会公开在证书日志里，勿含个人信息；登录后不可改。</small>
  </div>;

  let body: ReactNode;
  switch (state) {
    case 'unsupported':
      body = <Help>{remote.reason ? remoteReason(remote.reason) : '此主机暂不支持对外访问。'}</Help>;
      break;
    case 'off':
      body = firstUse ? <>
        {hostnameField}
        <Help>{remote.installed ? '打开后用你的 Tailscale 账号登录。' : '打开后先下载并校验 Tailscale，再用你的账号登录。'}</Help>
      </> : <>
        <Help>已关闭，登录保留；再打开时直接连接。</Help>
        <Row label="账号">{remote.login}</Row>
        {remote.address && <Row label="地址"><code>{remote.address}</code><span className="pf-settings-muted">（关闭期间无法访问）</span></Row>}
      </>;
      break;
    case 'installing':
    case 'starting': {
      const job = remote.job;
      body = <div className="pf-settings-panel pf-settings-remote-panel" role="group" aria-label={state === 'installing' ? 'Tailscale 安装进度' : 'Tailscale 启动进度'}>
        <p role="status">{job ? jobText(job) : state === 'installing' ? '正在安装 Tailscale…' : '正在启动 Tailscale…'}
          {job?.elapsedMs !== undefined && ` · 已用 ${formatDuration(job.elapsedMs)}`}</p>
        {job?.step === 'download' && <DownloadBar download={job.download} />}
        {state === 'installing' && job?.kind !== 'update' && <small className="pf-settings-muted">装好后接着登录 Tailscale。</small>}
        {state === 'installing' && cancel}
      </div>;
      break;
    }
    case 'waiting-login':
      body = <div className="pf-settings-panel pf-settings-remote-panel" role="group" aria-label="Tailscale 登录">
        <p>用你的 Tailscale 账号登录；手机也登录同一账号。</p>
        {remote.authUrl ? <div className="pf-settings-remote-scan">
          <QrCode className="pf-settings-remote-qr" value={remote.authUrl} label="Tailscale 登录链接的二维码" />
          <div className="pf-settings-remote-scan-text">
            {openLink(remote.authUrl, '打开登录链接', '登录链接')}
            <code className="pf-settings-remote-url">{remote.authUrl}</code>
            <small className="pf-settings-muted">也可以用手机扫码，在手机上登录。</small>
          </div>
        </div> : <p className="pf-settings-muted" role="status">正在向 Tailscale 获取登录链接…</p>}
        <p className="pf-settings-muted" role="status">在 Tailscale 完成登录后本页自动更新。</p>
        {cancel}
      </div>;
      break;
    case 'waiting-approval':
      body = <div className="pf-settings-panel pf-settings-remote-panel" role="group" aria-label="等待管理员批准">
        <p>此 tailnet 需管理员批准设备，批准后本页自动更新。</p>
        {remote.adminUrl && openLink(remote.adminUrl, '打开管理台', '管理台链接')}
        {cancel}
      </div>;
      break;
    case 'waiting-https':
      body = <div className="pf-settings-panel pf-settings-remote-panel" role="group" aria-label="开启 HTTPS 证书">
        <p>此 tailnet 还没开启 HTTPS 证书，开启后本页自动继续。</p>
        {remote.authUrl && <>
          {openLink(remote.authUrl, '开启 HTTPS 证书', '开启链接')}
          <code className="pf-settings-remote-url">{remote.authUrl}</code>
        </>}
        <small className="pf-settings-muted">开启后，主机名和 tailnet 名会写进公开的证书日志。</small>
        {cancel}
      </div>;
      break;
    case 'connected': {
      const expiry = remote.keyExpiry ? expiryText(remote.keyExpiry) : undefined;
      body = <div className="pf-settings-remote-connected">
        <div>
          {/* Text, not a link: the phone opens it (the QR code beside it); the Mac app opens no other address. */}
          <Row label="地址" className="pf-settings-remote-address">{remote.address ? <>
            <code>{remote.address}</code>
            <Button size="small" onClick={() => copy(remote.address!, '地址')}>复制地址</Button>
          </> : '正在读取…'}</Row>
          {remote.login && <Row label="账号">{remote.login}</Row>}
          <Row label="主机名"><code>{remote.hostname}</code></Row>
          {expiry && <Row label="登录到期" help={expiry.soon ? '到期后需重新登录；可在管理台关闭 key 过期。' : undefined}>{expiry.text}</Row>}
        </div>
        {remote.address && <figure className="pf-settings-remote-figure">
          <QrCode className="pf-settings-remote-qr" value={remote.address} label="此主机地址的二维码" />
          {/* One sentence for this QR (S15); the pairing QR is 手机's. */}
          <figcaption>手机浏览器扫码打开，再输入主机密钥</figcaption>
        </figure>}
        {/* The owner scanned this QR with the Android app, which refused it (2026-12-03): the app pairs from 手机 → 添加手机,
            a desktop's (a phone adds no phone, owner 12-06). */}
        {!phone && <p className="pf-settings-muted pf-settings-remote-pointer" role="note" aria-label="配对安卓 App">
          安卓 App 或免输密钥登录：<button type="button" className="pf-settings-remote-pointer-link"
            onClick={onOpenPairing}>去「手机」添加</button></p>}
      </div>;
      break;
    }
    case 'needs-reauth':
      body = <>
        <Help>{remote.reason ? remoteReason(remote.reason) : '此主机需要重新登录 Tailscale。'}</Help>
        {remote.login && <Row label="账号">{remote.login}</Row>}
      </>;
      break;
    case 'error':
      body = <>
        <ErrorDetail className="pf-settings-error pf-settings-remote-failure" detail={remote.detail}>
          {remote.reason ? remoteReason(remote.reason) : '对外访问出错。'}</ErrorDetail>
        {firstUse && hostnameField}
      </>;
      break;
  }

  const action = state === 'needs-reauth' ? <Button kind="primary" size="small" icon={<Icon name="key" />} disabled={Boolean(pending)}
      onClick={() => void run({ action: 'relogin' })}>{pending === 'relogin' ? '正在重新登录…' : '重新登录'}</Button>
    : state === 'error' ? <Button kind="primary" size="small" disabled={Boolean(pending)} onClick={() => void toggle(true).catch(() => {})}>
      {pending === 'enable' ? '正在重试…' : '重试'}</Button>
    : undefined;

  return <>
    <Section id="tailscale" title="Tailscale" scope="host" actions={<Button size="small" icon={<Icon name="refresh" />} disabled={read.loading}
      onClick={() => void read.refresh()}>刷新</Button>}>
      <div className="pf-settings-row pf-settings-remote-head" role="group" aria-label="Tailscale 连接">
        <span className="pf-settings-row-label">对外访问</span>
        <span className="pf-settings-row-control">
          <input className="pf-settings-switch" type="checkbox" role="switch" aria-label="开启对外访问" checked={access.value}
            disabled={switchBlocked || !access.enabled} onChange={event => access.change(event.target.checked)} />
          <span role="status"><StatusBadge label={badge} tone={tone} /></span>
          <InlineStatus phase={access.phase} />
        </span>
        {/* Who may open it, as 「允许 tailnet 所有成员访问」 stands (D2): the host's own login, or every member's. */}
        <small className="pf-settings-help">{remote.allowTailnet ? '同一 tailnet 所有成员的设备都可访问，仍需主机密钥。'
          : '仅你自己的设备可访问，手机需登录同一 Tailscale 账号。'}</small>
      </div>
      <LearnMore>Tailscale 免费版仅限非商业用途。</LearnMore>
      {body}
      {aside && <ErrorDetail className="pf-settings-error pf-settings-remote-failure" detail={remote.detail}>{aside}</ErrorDetail>}
      {action && <div className="pf-settings-actions">{action}</div>}
      {copied && <p className="pf-settings-muted" role="status">{copied}</p>}
      {read.pollFailed && <p className="pf-settings-error" role="status">无法读取进度，正在重试。</p>}
      {failure && <ErrorDetail className="pf-settings-error" detail={failure.detail}>{failure.message}</ErrorDetail>}
      {state !== 'unsupported' && <VersionRow remote={remote} busy={busy} pending={pending === 'update'} onUpdate={() => void run({ action: 'update' })} />}
      {state !== 'unsupported' && <InlineSwitch label="允许 tailnet 所有成员访问"
        description="打开后同一 tailnet 的成员也能打开登录页（仍需主机密钥）。"
        checked={remote.allowTailnet} onChange={allowTailnet => read.change({ action: 'access', allowTailnet })} />}
      {/* Off keeps the login (D4), so it can be signed out of there too: the host starts tailscaled for the logout. */}
      {(state === 'connected' || (state === 'off' && remote.login)) && <Row label="Tailscale 账号" help="此主机会离开 tailnet，再开启时需重新登录。">
        <Button size="small" disabled={Boolean(pending)} onClick={() => { setFailure(undefined); setLoggingOut({}); }}>
          {pending === 'logout' ? '正在退出…' : '退出 Tailscale'}</Button>
      </Row>}
    </Section>
    {asking && <ConfirmDialog title="关闭对外访问？" danger confirmLabel="关闭对外访问"
      message={<div className="pf-settings-confirm"><p>{cutOff}</p><p>Tailscale 登录保留，再打开时直接连接。</p></div>}
      onCancel={() => asking.answer(false)} onConfirm={() => asking.answer(true)} />}
    {loggingOut && <ConfirmDialog title={`退出 Tailscale 账号${remote.login ? ` ${remote.login}` : ''}？`} danger
      busy={pending === 'logout'} confirmLabel="退出 Tailscale" onCancel={() => setLoggingOut(undefined)} onConfirm={() => void logout()}
      message={<div className="pf-settings-confirm">
        {tailnetPage && <p>{cutOff}</p>}
        <p>此主机会离开 tailnet，再开启时需重新登录。</p>
        {loggingOut.failure && <ErrorDetail className="pf-settings-error" detail={loggingOut.failure.detail}>{loggingOut.failure.message}</ErrorDetail>}
      </div>} />}
  </>;
}

function failureOf(error: unknown): Failure {
  return error instanceof HostError ? { message: error.message, detail: error.detail } : { message: errorText(error) };
}

/** The Tailscale build on the host: installed against the latest stable, 更新 by hand (D6), required below the minimum. */
function VersionRow({ remote, busy, pending, onUpdate }: { remote: HostRemote; busy: boolean; pending: boolean; onUpdate: () => void }) {
  const { installed, latest, minimum, job } = remote;
  const required = Boolean(installed && minimum && compareVersions(installed, minimum) < 0);
  const newer = Boolean(installed && latest && compareVersions(latest, installed) > 0);
  const [badge, tone]: [string, BadgeTone?] = job?.kind === 'update' ? ['正在更新', 'blue'] : job?.kind === 'install' ? ['正在安装', 'blue']
    : !installed ? ['未安装'] : required ? ['需要更新', 'amber'] : newer ? ['有新版本', 'blue'] : ['已是最新', 'green'];
  return <div role="group" aria-label="Tailscale 版本">
    <Row label="Tailscale 程序" help={!installed ? '首次打开时下载，并核对签名和校验和。'
      : `已装 ${installed} · 最新 ${latest ?? '未知'}${required ? ` · 低于所需的 ${minimum}，请更新` : ''}`}>
      <span role="status"><StatusBadge label={badge} tone={tone} /></span>
      {(newer || required) && !job && <Button kind={required ? 'primary' : 'secondary'} size="small" icon={<Icon name="download" />} disabled={busy}
        onClick={onUpdate}>{pending ? '正在更新…' : latest ? `更新到 ${latest}` : '更新'}</Button>}
    </Row>
  </div>;
}
