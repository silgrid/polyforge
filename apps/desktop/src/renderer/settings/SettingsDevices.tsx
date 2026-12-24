import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode, Ref } from 'react';
import { copyText } from '@polyforge/ui/kit/browser';
import { countdown, dateMinute } from '@polyforge/ui/kit/browser';
import { ConfirmActionDialog, ErrorDetail, useConfirmAction } from '@polyforge/ui/kit/components';
import { androidApp, fingerprintText } from './android-app.ts';
import { connectionLost, HostError } from '@polyforge/ui/kit/browser';
import { usePhone } from '@polyforge/ui/kit/browser';
import { usePoll } from '@polyforge/ui/kit/browser';
import { useNow } from '@polyforge/ui/kit/browser';
import { SETTINGS_TERMS } from '@polyforge/ui/kit/components';
import { cancelPairing, cleartextOrigin, createPairing, loopbackOrigin, readDevices, removeDevice } from '@polyforge/ui/settings/read';
import type { DeviceList, Pairing, PairedDevice } from '@polyforge/ui/settings/read';
import { QrCode } from './QrCode.tsx';
import { Button, Empty, FoldRow, HelpTip, Icon, ReadState, reveal, RemoveButton, ScrollList, SettingBlock, SettingsSection, StatusBadge, useFold } from '@polyforge/ui/kit/components';
import './settings-devices.css';
import { useReadAgain } from '@polyforge/ui/kit/browser';

/*
 * 设置 › 主机 › 对外访问 › 手机 (plan-android §3, S2; a section of 对外访问, its id
 * 'devices'): the pairing QR code and the host's paired phones, from the device
 * routes (devices-client.ts). The same code signs in the Android app and any phone browser — an iPhone with the
 * Tailscale app scans it with its camera (PairLanding.tsx) and adds the page to its Home Screen; 对外访问's address QR
 * code only opens the page (the host key then): each QR code says so in one sentence (S15). 添加手机 asks for a
 * one-time ticket (5 minutes, one use) and shows it as `<origin>/app/pair#v1.<ticket>`; the page polls the list until the
 * phone shows up, then closes the code. Only a page logged in with the host key may add one (A4). Each phone can be
 * removed alone, asked first. A phone lists the paired phones only: adding one is a desktop's.
 */

const pollMs = 2000;
const cleartextWarning = '明文连接只在可信网络用；手机浏览器要用主机的 ts.net 地址。';
const cleartextMore = '二维码里的一次性票据、手机的设备凭据和登录 Cookie 在网络上可被看到。手机浏览器不能用此码登录（只有安卓 App 可以）：' +
  '要用 iPhone 或手机浏览器，请用主机的 ts.net 地址打开此页，再重新生成。';

const dateTime = (ms: number) => ms ? dateMinute(ms) : '未知';

type Failure = { message: string };
/** The open QR code: when this page received it, so the countdown never depends on the host's clock. */
type Shown = Pairing & { receivedAt: number };

export function SettingsDevices({ ref, connected, addressQr }: { ref?: Ref<HTMLDivElement>; connected: boolean; addressQr?: ReactNode }) {
  const [list, setList] = useState<DeviceList>();
  const [loading, setLoading] = useState(connected);
  const [readError, setReadError] = useState<HostError>();
  const [shown, setShown] = useState<Shown>();
  const [pending, setPending] = useState<'pair' | 'remove'>();
  const [failure, setFailure] = useState<Failure>();
  const [added, setAdded] = useState('');
  const [copied, setCopied] = useState(false);
  const removing = useConfirmAction<PairedDevice>();
  const phone = usePhone();
  const known = useRef<Set<string>>(undefined);
  const abort = useRef<AbortController>(undefined);

  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const lost = useReadAgain(() => void read());
  const read = useCallback(async (quiet = false) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    if (!quiet) setLoading(true);
    let waiting = false;
    try {
      const next = await readDevices(controller.signal);
      if (controller.signal.aborted) return;
      setList(next);
      setReadError(undefined);
      return next;
    } catch (error) {
      if (controller.signal.aborted) return;
      if (connectionLost(error)) {
        waiting = !quiet;
        lost();
      } else if (!quiet) {
        setList(undefined);
        setReadError(error instanceof HostError ? error : new HostError('无法读取手机列表。'));
      }
    } finally {
      if (!controller.signal.aborted && !waiting) setLoading(false);
    }
  }, [lost]);

  useEffect(() => {
    if (connected) void read();
    return () => abort.current?.abort();
  }, [connected, read]);

  // The code's countdown, and the list read again until the phone that scanned it shows up.
  const open = Boolean(shown);
  const now = useNow(1_000, open);
  usePoll(async () => {
    const fresh = (await read(true))?.devices.find(device => !known.current?.has(device.id));
    if (!fresh) return;
    setShown(undefined);
    setAdded(`已添加「${fresh.name}」。`);
  }, open ? pollMs : undefined, [open, read], false);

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

  /** 移除 confirmed: the dialog stays until the host answers; a refusal stays in it (CU8). */
  async function remove(device: PairedDevice) {
    setPending('remove');
    setFailure(undefined);
    setAdded('');
    try {
      await removeDevice(device.id);
      await read(true);
    } catch (error) {
      void read(true);
      throw error instanceof Error ? error : new Error('无法移除设备。');
    } finally {
      setPending(undefined);
    }
  }

  const remaining = shown ? shown.expiresIn - Math.max(0, now - shown.receivedAt) / 1000 : 0;
  const expired = Boolean(shown) && remaining <= 0;
  const canPair = Boolean(list?.canPair && !shown);
  const full = Boolean(list && list.devices.length >= list.max);
  // An opening at 添加手机 (openSettings focus 'pair', 对外访问's pointer) lands on it; read, a host that cannot pair on
  // the page itself, which says why.
  const refresh = connected && <Button size="small" icon={<Icon name="refresh" />} disabled={loading} onClick={() => void read()}>刷新</Button>;
  // Its place is the code's, at the list's end.
  const add = !phone && canPair && list && <SettingBlock><button type="button" className="pf-set-link" data-settings-target="pair"
    disabled={pending === 'pair' || full} onClick={() => void pair()}>{pending === 'pair' ? '正在生成…' : '添加手机'}</button></SettingBlock>;
  return <div ref={ref} id="settings-devices" className="pf-settings-devices" tabIndex={-1}
    data-settings-section="devices" data-settings-target={!phone && !canPair && !loading ? 'pair' : undefined}>
    <SettingsSection title="手机" actions={refresh}>
    {!connected ? <SettingBlock><Empty>未连接主机</Empty></SettingBlock> : <>
      {addressQr && <SettingBlock>{addressQr}</SettingBlock>}
      {phone ? <SettingBlock><p className="pf-settings-note" role="note">添加手机请在电脑上操作；这里可以移除已添加的手机。</p></SettingBlock> : <>
        {full && canPair && <SettingBlock><p className="pf-settings-note" role="note">已满 {list!.max} 台，请先移除不用的手机。</p></SettingBlock>}
        {list && !list.canPair && <SettingBlock><p className="pf-settings-note" role="note">只有用主机密钥登录的页面能添加手机。</p></SettingBlock>}
        {added && <SettingBlock><p className="pf-settings-muted" role="status">{added}</p></SettingBlock>}
      </>}
      {phone || !list ? <SettingBlock>
        <h4 className="pf-settings-subhead">已添加的手机</h4>
        {!list ? (readError?.status === 404 ? <p className="pf-settings-note" role="note">此主机版本过旧，不支持添加手机。请先更新主机。</p>
          : <ReadState loading={loading} error={readError?.message ?? '无法读取手机列表。'} what="手机列表" onRetry={() => void read()} />)
          : <DeviceRows list={list} pending={pending === 'remove'} onRemove={removing.ask} />}
      </SettingBlock> : <DesktopRows list={list} pending={pending === 'remove'} onRemove={removing.ask} />}
      {shown && <SettingBlock><div ref={reveal} className="pf-settings-panel pf-settings-devices-pair" role="group" aria-label="配对二维码">
        <div className="pf-settings-devices-scan">
          <div className="pf-settings-devices-code" data-expired={expired || undefined}>
            <QrCode className="pf-settings-devices-qr" value={shown.url} label="手机配对二维码" />
            {expired && <span className="pf-settings-devices-expired">已过期</span>}
          </div>
          <div className="pf-settings-devices-scan-text">
            <p>安卓 App：点「扫码添加主机」扫左侧二维码。</p>
            <p>其他手机：连上 Tailscale 后用相机扫码登录。</p>
            <p className="pf-settings-devices-target">地址 <code>{shown.origin}</code>
              {shown.cleartext && <StatusBadge label="明文" tone="amber" />}</p>
            {expired ? <p className="pf-settings-error" role="status">二维码已过期，请重新生成。</p>
              : <p role="timer" aria-live="off" aria-label="剩余有效时间">{`${countdown(remaining * 1000)} 后失效`}</p>}
            <small className="pf-settings-muted">一次性码，别截图外发。</small>
            {copied && <p className="pf-settings-muted" role="status">已复制配对链接：5 分钟内在手机主屏幕 App 里粘贴。</p>}
            <div className="pf-settings-actions">
              <Button size="small" kind={expired ? 'primary' : 'secondary'} icon={<Icon name="refresh" />} disabled={pending === 'pair'}
                onClick={() => void pair()}>{pending === 'pair' ? '正在生成…' : '重新生成'}</Button>
              <Button size="small" icon={<Icon name="link" />} disabled={expired} onClick={() => void copyLink()}>复制配对链接</Button>
              <Button size="small" onClick={close}>取消</Button>
            </div>
          </div>
        </div>
        {shown.cleartext && <div className="pf-settings-devices-warning" role="note">{cleartextWarning}<HelpTip label="明文说明">{cleartextMore}</HelpTip></div>}
        {loopbackOrigin(shown.origin) && <p className="pf-settings-devices-warning" role="note">
          此地址手机打不开：请从局域网地址或主机的 ts.net 地址打开此页。</p>}
      </div></SettingBlock>}
      {add}
      {!phone && <AndroidApp />}
    </>}
    {failure && <SettingBlock><ErrorDetail className="pf-settings-error">{failure.message}</ErrorDetail></SettingBlock>}
    <ConfirmActionDialog action={removing} title={`移除「${removing.subject?.name ?? ''}」？`} confirmLabel="移除" onConfirm={remove}
      points={['该设备立即退出登录，再连需重新扫码。',
        ...removing.subject?.current ? [phone ? SETTINGS_TERMS.phoneCutOff : '这是此设备：移除后此页也会退出。'] : []]} />
    </SettingsSection>
  </div>;
}

/** 安卓 App: its download; its name opens the certificate it is signed with. */
function AndroidApp() {
  const row = useFold()('cert');
  const fingerprint = androidApp.certificateSha256;
  return <FoldRow {...row} role="group" aria-label="安卓 App" name="安卓 App" control={<a className="desktop-button" data-kind="secondary" data-size="small"
    href={androidApp.downloadUrl} target="_blank" rel="noreferrer noopener"><Icon name="download" />下载安卓 App</a>}>
    <SettingBlock className="pf-settings-devices-cert"><p>签名证书 SHA-256</p>{fingerprint ? <code>{fingerprintText(fingerprint)}</code> : '尚未发布'}</SettingBlock>
  </FoldRow>;
}

/** The phone app a device paired from, or a phone browser (devices.ts platforms); an unknown one as the host names it. */
const platformLabel = (platform: string) => platform === 'android' ? 'Android' : platform === 'ios' ? 'iPhone'
  : platform === 'web' ? '浏览器' : platform;

const devicePlace = (device: PairedDevice) => `${platformLabel(device.platform)} · 添加于 ${dateTime(device.createdAt)} · 最近登录 ${dateTime(device.lastSeenAt)}`;
const deviceBadges = (device: PairedDevice) => <>{device.current && <StatusBadge label="此设备" tone="blue" />}
  {cleartextOrigin(device.origin) && <StatusBadge label="明文" tone="amber" />}</>;

function DesktopRows({ list, pending, onRemove }: { list: DeviceList; pending: boolean; onRemove: (device: PairedDevice) => void }) {
  const fold = useFold();
  if (!list.devices.length) return <SettingBlock><Empty>还没有添加手机</Empty></SettingBlock>;
  return <ScrollList>{list.devices.map(device => <FoldRow key={device.id} {...fold(device.id)} role="group" aria-label={device.name}
    name={<>{device.name} {deviceBadges(device)}</>} note={`最近登录 ${dateTime(device.lastSeenAt)}`}
    control={<RemoveButton label={`移除 ${device.name}`} disabled={pending} onClick={() => onRemove(device)} />}>
    <SettingBlock><p>{devicePlace(device)}</p>{device.origin && <p className="pf-settings-devices-origin">{device.origin}</p>}</SettingBlock>
  </FoldRow>)}</ScrollList>;
}

function DeviceRows({ list, pending, onRemove }: { list: DeviceList; pending: boolean; onRemove: (device: PairedDevice) => void }) {
  if (!list.devices.length) return <Empty>还没有添加手机</Empty>;
  return <>
    <ul className="pf-settings-devices-list" aria-label="已添加的手机">
      {list.devices.map(device => <li key={device.id} className="pf-set-card pf-settings-devices-row" aria-label={device.name}>
        <span className="pf-settings-devices-icon" data-platform={device.platform} aria-hidden="true"><Icon name="phone" /></span>
        <div className="pf-settings-grow">
          <div className="pf-settings-devices-name">{device.name}
            {deviceBadges(device)}</div>
          <small className="pf-settings-muted">{devicePlace(device)}</small>
          {device.origin && <small className="pf-settings-muted pf-settings-devices-origin">{device.origin}</small>}
        </div>
        <Button size="small" disabled={pending} onClick={() => onRemove(device)}>移除</Button>
      </li>)}
    </ul>
    <small className="pf-settings-muted">{`${list.devices.length} / ${list.max} 台`}</small>
  </>;
}
