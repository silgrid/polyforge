// 设置 → Polyforge: the built-in AIHub's first-use prompt (plan-builtin-aihub §7.5, P2). On the Mac the hub starts by
// default (PF_STATION_AIHUB_DEFAULT=on); D4 makes no project by itself, so once it runs and this host has neither a
// project in it nor a workspace bound to it, one prompt names it and offers the next step: binding a workspace, where
// 「新建项目〈目录名〉并绑定」 (SettingsWorkspaces.tsx) does it in one click. 「不再提示」 is kept per host in the host's
// saved UI state (/api/client-state, workstation/service/client-state.ts: opaque values per key; the page's own store
// in client-state.ts leaves this key alone), so every browser and the Mac app see it dismissed.
import { useEffect, useState } from 'react';
import type { ProjectCandidates } from '../../shared/contract.ts';
import type { WorkspaceIndex } from '../../shared/workspaces.ts';
import type { HostAihub } from './aihub-client.ts';
import { firstUseProfile } from './aihub-first-use.ts';
import { Button, Icon } from './ui.tsx';
import { fetchWithLogin } from '../host-login.ts';
import './aihub-intro.css';

/** The host's saved UI state key: `{ dismissed: true, at }` once 「不再提示」 was pressed on this host. */
export const introKey = 'builtinAihubIntro';
const clientStatePath = '/api/client-state';

/** Whether the host's saved UI state says the prompt was dismissed; undefined while unknown (unread or unreadable). */
function useDismissed(connected: boolean) {
  const [dismissed, setDismissed] = useState<boolean>();
  useEffect(() => {
    if (!connected) return;
    const controller = new AbortController();
    fetchWithLogin(clientStatePath, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: controller.signal })
      .then(async response => {
        if (!response.ok) return;
        const state = (await response.json() as { state?: Record<string, unknown> })?.state;
        const saved = state?.[introKey];
        setDismissed(Boolean(saved && typeof saved === 'object' && (saved as { dismissed?: unknown }).dismissed === true));
      })
      .catch(() => { /* unreadable: the prompt stays hidden rather than nag on every open */ });
    return () => controller.abort();
  }, [connected]);
  async function dismiss() {
    setDismissed(true);
    // A save that fails leaves it hidden here; the next open may show it once more.
    await fetchWithLogin(clientStatePath, { method: 'PATCH', credentials: 'same-origin', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [introKey]: { dismissed: true, at: new Date().toISOString() } }) })
      .catch(() => undefined);
  }
  return { dismissed, dismiss };
}

/**
 * The prompt. `onNext` opens the 工作空间 tab (absent on that tab: the step is right below). `onLoadProjects` reads the
 * built-in AIHub's projects: any project there means it is in use already.
 */
export function AihubIntro({ hub, index, connected, local, onLoadProjects, onNext, revision }: {
  hub?: HostAihub; index?: WorkspaceIndex; connected: boolean; local: boolean;
  /** The projects are read again when it changes (the shown tab: a project may have been made in 项目). */
  revision?: string;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onNext?: () => void;
}) {
  const { dismissed, dismiss } = useDismissed(connected);
  const profile = firstUseProfile(hub, index);
  // undefined while unread; a read that fails counts as none (the binding check above is the main sign).
  const [projects, setProjects] = useState<number>();
  useEffect(() => {
    if (!profile || dismissed !== false) return;
    if (!onLoadProjects) { setProjects(0); return; }
    let current = true;
    onLoadProjects(profile).then(value => { if (current) setProjects(value.candidates?.length ?? 0); },
      () => { if (current) setProjects(0); });
    return () => { current = false; };
  }, [profile, dismissed, revision]); // eslint-disable-line react-hooks/exhaustive-deps -- read once per shown tab
  if (!connected || !profile || dismissed !== false || projects !== 0 || !hub) return null;
  const name = hub.admin?.displayName;
  return <section className="pf-aihub-intro" aria-label="内置 AIHub 已就绪">
    <span className="pf-settings-tile" data-tone="blue" aria-hidden="true"><Icon name="computer" /></span>
    <div className="pf-settings-grow">
      <h3>内置 AIHub 已就绪</h3>
      <p>{`${name ? `管理员 ${name}，` : ''}数据保存在${local ? '本机（导出数据时一并备份）' : '此主机'}。`}
        {'它是此主机自带的 AIHub，你的个人项目和工单只保存在这里，与团队 AIHub 互不相通。'}</p>
      <p>{onNext ? '下一步：把一个工作空间绑定到内置 AIHub，在「工作空间」里点「新建项目并绑定」即可。'
        : '下一步：在下方工作空间的「内置 AIHub」里点「新建项目并绑定」。'}</p>
    </div>
    <div className="pf-aihub-intro-actions">
      {onNext && <Button kind="primary" size="small" onClick={onNext}>去绑定工作空间</Button>}
      <Button size="small" onClick={() => void dismiss()}>不再提示</Button>
    </div>
  </section>;
}
