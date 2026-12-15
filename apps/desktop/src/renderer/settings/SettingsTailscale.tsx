import { useEffect, useState } from 'react';
import { Button, Empty, PageHead, ReadState, Section } from '@polyforge/ui/kit/components';
import { clientApp } from '../client-workstations.ts';
import type { WorkstationResult } from '../../shared/client-app-bridge.ts';

// 设置 › 主机 › Tailscale 节点: the embedded node this app reaches its tailnet hosts through — its state, the account
// and tailnet it is in, the key's expiry — and its login (the link opens in the system browser, the wait for the node
// is part of the call) and logout. It is this app's own node, whichever host's page shows this page; a browser, an
// older app and a phone app have no bridge for it, and the page says the app has no node.
type NodeState = { state: string; loginName: string; tailnet: string; keyExpiry: string; keyExpired: boolean };

/** The node's backend state, in the words this page says it in. */
function stateText(state: string, keyExpired: boolean): string {
  if (state === 'Running') return '已连接';
  if (state === 'NeedsLogin' || state === 'NeedsMachineAuth') return '未登录';
  if (state === 'keyExpired' || keyExpired) return '密钥已过期，请重新登录。';
  if (state === 'Stopped') return '未运行';
  return state === 'Starting' ? '正在启动' : `状态：${state}`;
}

export function SettingsTailscale() {
  const bridge = clientApp()?.tailscale;
  // undefined while reading, null when this app has no node to show.
  const [state, setState] = useState<NodeState | null>();
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const read = () => {
    void bridge?.state().then(value => setState(value ?? null), () => setState(null));
    if (!bridge) setState(null);
  };
  useEffect(read, [bridge]);
  /** One of the two actions, with the node read back after it ends (the login call waits for the node to come up). */
  const act = async (run: () => Promise<WorkstationResult>) => {
    if (busy) return;
    setBusy(true);
    setFailure('');
    try {
      const result = await run();
      if (!result.ok) setFailure(result.message);
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
      read();
    }
  };
  const running = state?.state === 'Running';
  return <>
    <PageHead title="Tailscale 节点" description="内置的 Tailscale 节点：远程主机的 *.ts.net 页面都从它走，不需要再安装 Tailscale。" />
    <Section title="节点" scope="device">
      {state === undefined ? <ReadState loading error={undefined} what="节点状态" /> : state === null ? <Empty>此应用没有内置 Tailscale 节点。</Empty> : <>
        <div className="pf-settings-row">
          <span>{stateText(state.state, state.keyExpired)}</span>
        </div>
        {running && <>
          <div className="pf-settings-row"><span>账号</span><span>{state.loginName || '（未知）'}</span></div>
          <div className="pf-settings-row"><span>tailnet</span><span>{state.tailnet || '（未知）'}</span></div>
          <div className="pf-settings-row"><span>密钥过期时间</span>
            <span>{state.keyExpiry ? new Date(state.keyExpiry).toLocaleString() : '不过期'}</span></div>
        </>}
        <div className="pf-settings-row">
          {running
            ? <Button kind="danger" disabled={busy} onClick={() => void act(bridge!.logout)}>退出登录</Button>
            : <Button kind="primary" disabled={busy} onClick={() => void act(bridge!.login)}>登录</Button>}
        </div>
        {failure && <div className="pf-settings-row" role="alert">{failure}</div>}
      </>}
    </Section>
  </>;
}
