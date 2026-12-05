import { useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '../clipboard.ts';
import { ConfirmDialog, ErrorDetail } from '../ui/index.ts';
import { androidApp, fingerprintText } from './android-app.ts';
import { HostError } from '../host-login.ts';
import { cancelPairing, cleartextOrigin, createPairing, loopbackOrigin, readDevices, removeDevice } from './devices-client.ts';
import type { DeviceList, Pairing, PairedDevice } from './devices-client.ts';
import { QrCode } from './QrCode.tsx';
import { Button, Empty, Icon, SectionHead } from './ui.tsx';
import './settings-devices.css';

/*
 * 设置 → 对外访问 → 手机 (plan-android §3, S2): the Android app's pairing QR code and the host's paired phones, from the
 * device routes (devices-client.ts). Since dev.27 (PWA lane) the same code also signs in any phone browser — an iPhone
 * with the Tailscale app scans it with its camera (PairLanding.tsx) and adds the page to its Home Screen; the address QR
 * code of 对外访问 above only opens the page (the host key then), as its caption says. 添加手机 asks for a one-time ticket (5 minutes, one use) and shows it as
 * `<origin>/app/pair#v1.<ticket>`; the page polls the list until the phone shows up, then closes the code. Only a page
 * logged in with the host key may add one (A4). Each phone can be removed alone; the download link and the signing
 * certificate's fingerprint sit at the top for the first install.
 */

const pollMs = 2000;
const cleartextWarning = '明文连接：二维码里的一次性票据、手机的设备凭据和登录 Cookie 在网络上可被看到，只在可信网络使用；公网主机建议打开「对外访问」，经 Tailscale 连接。';

function clock(seconds: number) {
  const total = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function dateTime(ms: number) {
  if (!ms) return '未知';
  const at = new Date(ms);
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

type Failure = { message: string };
/** The open QR code: when this page received it, so the countdown never depends on the host's clock. */
type Shown = Pairing & { receivedAt: number };

export function SettingsDevices({ enabled }: { enabled: boolean }) {
  const [list, setList] = useState<DeviceList>();
  const [loading, setLoading] = useState(enabled);
  const [readError, setReadError] = useState<HostError>();
  const [shown, setShown] = useState<Shown>();
  const [now, setNow] = useState(() => Date.now());
  const [pending, setPending] = useState<'pair' | 'remove'>();
  const [failure, setFailure] = useState<Failure>();
  const [added, setAdded] = useState('');
  const [copied, setCopied] = useState(false);
  const [removing, setRemoving] = useState<PairedDevice>();
  const known = useRef<Set<string>>(undefined);
  const abort = useRef<AbortController>(undefined);

  const read = useCallback(async (quiet = false) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    if (!quiet) setLoading(true);
    try {
      const next = await readDevices(controller.signal);
      if (controller.signal.aborted) return;
      setList(next);
      setReadError(undefined);
      return next;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!quiet) {
        setList(undefined);
        setReadError(error instanceof HostError ? error : new HostError('无法读取手机列表。'));
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (enabled) void read();
    return () => abort.current?.abort();
  }, [enabled, read]);

  // The code's countdown, and the list read again until the phone that scanned it shows up.
  const open = Boolean(shown);
  useEffect(() => {
    if (!open) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => void read(true).then(next => {
      const fresh = next?.devices.find(device => !known.current?.has(device.id));
      if (!fresh) return;
      setShown(undefined);
      setAdded(`已添加「${fresh.name}」。`);
    }), pollMs);
    return () => { clearInterval(tick); clearInterval(poll); };
  }, [open, read]);

  // A code left open when the page goes elsewhere stops working at once.
  const showing = useRef(false);
  showing.current = open;
  useEffect(() => () => { if (showing.current) void cancelPairing(); }, []);

  async function pair() {
    if (pending) return;
    setPending('pair');
    setFailure(undefined);
    setAdded('');
    try {
      const pairing = await createPairing();
      known.current = new Set(list?.devices.map(device => device.id));
      setNow(Date.now());
      setCopied(false);
      setShown({ ...pairing, receivedAt: Date.now() });
    } catch (error) {
      setFailure({ message: error instanceof Error ? error.message : '无法生成配对二维码。' });
    } finally {
      setPending(undefined);
    }
  }

  /** The link alone, for a phone's Home Screen app to paste (PwaSignIn.tsx): Universal Clipboard, AirDrop, a message to oneself. */
  async function copyLink() {
    if (!shown) return;
    try {
      await copyText(shown.url);
      setCopied(true);
    } catch {
      setFailure({ message: '无法复制配对链接。' });
    }
  }

  function close() {
    setShown(undefined);
    void cancelPairing();
  }

  async function remove(device: PairedDevice) {
    setPending('remove');
    setFailure(undefined);
    setAdded('');
    try {
      await removeDevice(device.id);
      setRemoving(undefined);
      await read(true);
    } catch (error) {
      setRemoving(undefined);
      setFailure({ message: error instanceof Error ? error.message : '无法移除设备。' });
      void read(true);
    } finally {
      setPending(undefined);
    }
  }

  const remaining = shown ? shown.expiresIn - (now - shown.receivedAt) / 1000 : 0;
  const expired = Boolean(shown) && remaining <= 0;
  const fingerprint = androidApp.certificateSha256;

  const canPair = Boolean(list?.canPair && !shown);
  // An opening at 添加手机 (openSettings focus 'pair', 对外访问's pointer) lands on it; read, a host that cannot pair on
  // the block itself, which says why.
  return <section id="settings-devices" className="pf-settings-devices" aria-label="手机" tabIndex={-1}
    data-settings-target={!canPair && !loading ? 'pair' : undefined}>
    <SectionHead title="手机" actions={canPair && list ? <Button size="small" kind="primary" icon={<Icon name="plus" />} data-settings-target="pair"
      disabled={pending === 'pair' || list.devices.length >= list.max} onClick={() => void pair()}>
      {pending === 'pair' ? '正在生成…' : '添加手机'}</Button> : undefined} />
    <ul className="pf-settings-devices-ways" aria-label="两种添加方式">
      <li><strong>Polyforge 安卓 App</strong>
        <span className="pf-settings-muted">在 App 里点「扫码添加主机」，扫描「添加手机」的二维码。</span></li>
      <li><strong>任意手机浏览器 + Tailscale App（iPhone 用这种）</strong>
        <span className="pf-settings-muted">先打开「对外访问」。手机装官方 Tailscale App，登录与此主机相同的 Tailscale 账号并连接；用系统相机扫描「添加手机」的二维码，在打开的页面点「登录此浏览器」，再按提示「添加到主屏幕」。</span></li>
    </ul>
    <p className="pf-settings-muted">「对外访问」的网址码只打开页面，要输入主机密钥；「添加手机」的码免输密钥，5 分钟内有效、只能用一次。iPhone 主屏幕上的 Polyforge 与 Safari 不共用登录：第一次从主屏幕打开若要求登录，再生成一个码，在主屏幕 App 里粘贴配对链接（扫码后在页面点「复制配对链接」，或点二维码旁的「复制链接」发到手机），也可以输入主机密钥。每台设备有自己的登录，可在下面单独移除；更换主机密钥会移除全部设备。</p>
    <div className="pf-settings-devices-app" role="group" aria-label="安卓 App">
      <a className="desktop-button" data-kind="secondary" data-size="small" href={androidApp.downloadUrl} target="_blank" rel="noreferrer noopener">
        <Icon name="download" />下载安卓 App</a>
      <dl className="pf-settings-info pf-settings-devices-cert">
        <dt>签名证书 SHA-256</dt>
        <dd>{fingerprint ? <code>{fingerprintText(fingerprint)}</code> : <span className="pf-settings-muted">尚未发布（首个签名版发布后在此显示，安装前请核对）</span>}</dd>
      </dl>
    </div>
    {!enabled ? <Empty>未连接主机</Empty>
      : !list ? <div className="pf-settings-read-state">
        {loading ? <p className="pf-settings-muted" role="status">正在读取手机列表…</p>
          : readError?.status === 404 ? <p className="pf-settings-muted">此主机版本过旧，不支持添加手机。请先更新主机。</p>
          : <><ErrorDetail className="pf-settings-error">{readError?.message ?? '无法读取手机列表。'}</ErrorDetail>
            <Button onClick={() => void read()}>重试</Button></>}
      </div>
      : <>
        {!list.canPair && <p className="pf-settings-note" role="note">只有用主机密钥登录的页面能添加手机；手机上的页面不能再添加别的设备。</p>}
        {shown && <div className="pf-settings-devices-pair" role="group" aria-label="配对二维码">
          <div className="pf-settings-devices-scan">
            <div className="pf-settings-devices-code" data-expired={expired || undefined}>
              <QrCode className="pf-settings-devices-qr" value={shown.url} label="手机配对二维码" />
              {expired && <span className="pf-settings-devices-expired">已过期</span>}
            </div>
            <div className="pf-settings-devices-scan-text">
              <p>安卓 App：点「扫码添加主机」扫描左侧二维码。</p>
              <p>iPhone 或其他手机：连上 Tailscale 后用系统相机扫描，在打开的页面登录。</p>
              <p className="pf-settings-devices-target">地址 <code>{shown.origin}</code>
                {shown.cleartext && <span className="pf-settings-badge" data-tone="amber">明文</span>}</p>
              {expired ? <p className="pf-settings-error" role="status">二维码已过期，请重新生成。</p>
                : <p role="timer" aria-live="off" aria-label="剩余有效时间">{`${clock(remaining)} 后失效`}</p>}
              <small className="pf-settings-muted">二维码含一次性票据：5 分钟内有效，只能用一次。不要截图或发给别人（链接只发给你自己的手机）；重新生成后旧码立即失效。</small>
              {copied && <p className="pf-settings-muted" role="status">已复制配对链接：5 分钟内在手机的主屏幕 App 里粘贴。</p>}
              <div className="pf-settings-actions">
                <Button size="small" kind={expired ? 'primary' : 'secondary'} icon={<Icon name="refresh" />} disabled={pending === 'pair'}
                  onClick={() => void pair()}>{pending === 'pair' ? '正在生成…' : '重新生成'}</Button>
                <Button size="small" icon={<Icon name="link" />} disabled={expired} onClick={() => void copyLink()}>复制链接</Button>
                <Button size="small" onClick={close}>取消</Button>
              </div>
            </div>
          </div>
          {shown.cleartext && <p className="pf-settings-devices-warning" role="note">{cleartextWarning}
            {' 手机浏览器不能用此码登录（只有安卓 App 可以）：要用 iPhone 或手机浏览器，请先打开「对外访问」，再重新生成。'}</p>}
          {loopbackOrigin(shown.origin) && <p className="pf-settings-devices-warning" role="note">
            此地址只在这台电脑上可用，手机打不开。请从手机能访问的地址（例如局域网 IP）打开此页再添加，或先打开「对外访问」。</p>}
        </div>}
        {added && <p className="pf-settings-muted" role="status">{added}</p>}
        <DeviceRows list={list} pending={pending === 'remove'} onRemove={setRemoving} />
      </>}
    {failure && <ErrorDetail className="pf-settings-error">{failure.message}</ErrorDetail>}
    {removing && <ConfirmDialog title={`移除「${removing.name}」？`} danger busy={pending === 'remove'} confirmLabel="移除"
      onCancel={() => setRemoving(undefined)} onConfirm={() => void remove(removing)}
      message={<div className="pf-settings-devices-confirm">
        <p>这台设备会立即退出登录，之后要重新扫码才能再连接。</p>
        {removing.current && <p>这是你正在使用的设备：移除后此页也会退出登录。</p>}
      </div>} />}
  </section>;
}

/** The phone app a device paired from, or a phone browser (devices.ts platforms); an unknown one as the host names it. */
const platformLabel = (platform: string) => platform === 'android' ? 'Android' : platform === 'ios' ? 'iPhone'
  : platform === 'web' ? '浏览器' : platform;

function DeviceRows({ list, pending, onRemove }: { list: DeviceList; pending: boolean; onRemove: (device: PairedDevice) => void }) {
  if (!list.devices.length) return <Empty>还没有添加手机</Empty>;
  return <>
    <ul className="pf-settings-devices-list" aria-label="已添加的手机">
      {list.devices.map(device => <li key={device.id} className="pf-settings-devices-row" aria-label={device.name}>
        <span className="pf-settings-devices-icon" data-platform={device.platform} aria-hidden="true"><Icon name="phone" /></span>
        <div className="pf-settings-grow">
          <div className="pf-settings-devices-name">{device.name}
            {device.current && <span className="pf-settings-badge" data-tone="blue">此设备</span>}
            {cleartextOrigin(device.origin) && <span className="pf-settings-badge" data-tone="amber" title="经明文 HTTP 添加">明文</span>}</div>
          <small className="pf-settings-muted">{`${platformLabel(device.platform)} · 添加于 ${dateTime(device.createdAt)} · 最近登录 ${dateTime(device.lastSeenAt)}`}</small>
          {device.origin && <small className="pf-settings-muted pf-settings-devices-origin">{device.origin}</small>}
        </div>
        <Button size="small" disabled={pending} onClick={() => onRemove(device)}>移除</Button>
      </li>)}
    </ul>
    <small className="pf-settings-muted">{`${list.devices.length} / ${list.max} 台`}</small>
  </>;
}
