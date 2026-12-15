import { useEffect, useState } from 'react';
import { usePoll } from '@polyforge/ui/kit/browser';
import { Button, ErrorDetail, InlineField, InlineSwitch, LearnMore, SectionHead, StatusBadge } from '@polyforge/ui/kit/components';
import type { MobileAccessBridge, MobileAccessResult, MobileAccessState } from '@polyforge/ui/kit/browser';

/*
 * 设置 › 主机 › 对外访问 › 手机's own network: the Mac app's built-in Tailscale node
 * (packages/ui/src/kit/page-bridge.ts MobileAccessBridge, the app's main/darwin-host-app.ts). The switch is host.json's
 * `tailscaleEnabled`; off stops the node, hides its 健康检查 row and leaves the phones without a way in. Logging in opens
 * the system browser, then the app configures Serve and rewrites the host's origin to the ts.net name; the pairing QR
 * code below then carries that address. A browser, a phone and an older app have no bridge: nothing shows. The state is
 * read on the app's own answer only — this page polls it while it is open.
 */

const pollMs = 2_000;
/** What this page may call of window.polyforgeClient (the app's bridge defines the rest elsewhere). */
type Bridge = { mobileAccess?: MobileAccessBridge; workstations?: { list(): Promise<readonly { current: boolean; local: boolean }[]> } };
const app = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/** The node's phase in one sentence; 'serving' carries the phones' address, the rest say what to do. */
export function mobileAccessText(state: MobileAccessState): { text: string; tone?: 'green' | 'amber' | 'red' } {
  switch (state.phase) {
    case 'off': return { text: '已关闭：手机将连不上本主机。打开后节点随主机自动运行，不弹窗。', tone: 'amber' };
    case 'wait-login': return { text: '请在浏览器中完成 Tailscale 登录；下方可重新打开登录页。' };
    case 'publish': return { text: '登录完成，正在配置对外访问（Serve 与主机地址）…' };
    case 'signed-out': return { text: '内置 Tailscale 节点尚未登录。' };
    case 'not-running': return { text: '内置 Tailscale 节点尚未运行或等待批准。', tone: 'amber' };
    case 'no-certificate': return { text: 'tailnet 未启用 HTTPS 证书，手机无法经 ts.net 访问。', tone: 'red' };
    case 'serve-unavailable': return { text: '有 HTTPS 证书域名，但无法读取 Serve 配置。', tone: 'amber' };
    case 'serve-not-ready': return { text: '有 HTTPS 证书域名，但页面和预览的 HTTPS Serve 未正确配置。', tone: 'amber' };
    case 'serving': return { text: `手机可经 ${state.dnsName ? `https://${state.dnsName}` : 'ts.net 地址'} 访问；下方「添加手机」的二维码即是该地址。`, tone: 'green' };
    default: return { text: '无法读取内置 Tailscale 节点的状态。', tone: 'amber' };
  }
}

export function SettingsMobileAccess() {
  const [bridge, setBridge] = useState<MobileAccessBridge>();
  const [local, setLocal] = useState(false);
  const [state, setState] = useState<MobileAccessState>();
  const [nodeName, setNodeName] = useState<string>();
  const [failure, setFailure] = useState<string>();
  const [loggingIn, setLoggingIn] = useState(false);

  // Only the Mac app's own host page shows this: a remote host's 对外访问 is not this Mac's node.
  useEffect(() => {
    const own = app();
    if (own?.mobileAccess) setBridge(own.mobileAccess);
    void own?.workstations?.list().then(rows => setLocal(rows.find(row => row.current)?.local === true)).catch(() => {});
  }, []);

  usePoll(async signal => {
    const next = await bridge?.state();
    if (!signal.aborted) setState(next);
  }, bridge && local ? pollMs : undefined, [bridge, local]);

  if (!bridge || !local || !state) return null;
  const { text, tone } = mobileAccessText(state);
  const phase = state.phase;
  async function run(work: () => Promise<MobileAccessResult>) {
    setFailure(undefined);
    setLoggingIn(true);
    try {
      const answer = await work();
      if (!answer.ok) setFailure(answer.message);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : '操作失败，请重试。');
    } finally {
      setLoggingIn(false);
      setState(await bridge!.state());
    }
  }
  return <section className="pf-settings-group" aria-label="手机的网络">
    <SectionHead title="手机的网络（内置 Tailscale 节点）" scope="host" />
    <InlineSwitch label="允许手机连接" checked={state.enabled} description="关闭后内置 Tailscale 节点随主机停止，健康检查也不再显示它的行。"
      onChange={on => run(() => bridge.setEnabled(on))} />
    <p className="pf-settings-note" role="note"><StatusBadge label={phase === 'serving' ? '正常' : '提醒'} tone={tone} />{text}</p>
    {state.enabled && <>
      {phase === 'no-certificate' && <p className="pf-settings-note">请在后台 DNS 页开启（开启后重新登录重试）：
        <a href="https://login.tailscale.com/admin/dns" target="_blank" rel="noreferrer noopener">https://login.tailscale.com/admin/dns</a></p>}
      {(phase === 'signed-out' || phase === 'not-running') && <div className="pf-settings-actions">
        <InlineField label="节点名" value={nodeName ?? state.hostName} onSave={setNodeName} validate={value =>
          value && !/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(value) ? '节点名只能以字母或数字开头，后接字母、数字和连字符。' : undefined} />
        <Button size="small" kind="primary" disabled={loggingIn} onClick={() => void run(() => bridge.login(nodeName ?? ''))}>
          {loggingIn ? '登录中…' : '登录 Tailscale'}</Button>
      </div>}
      {phase === 'wait-login' && state.loginUrl && <div className="pf-settings-actions">
        <a className="desktop-button" data-kind="secondary" data-size="small" href={state.loginUrl} target="_blank" rel="noreferrer noopener">重新打开登录页</a>
      </div>}
      <LearnMore>
        <p>手机经主机的 ts.net 地址访问本主机：先在此登录内置 Tailscale 节点，再在下方「添加手机」生成配对二维码，手机登录同一 Tailscale 后扫码。</p>
      </LearnMore>
    </>}
    {failure && <ErrorDetail className="pf-settings-error">{failure}</ErrorDetail>}
  </section>;
}
