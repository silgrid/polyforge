import { createRoot } from 'react-dom/client';
import '../renderer/workstations.css';

/** The SSH target to prefill the window with (an offline row's 「管理（SSH）」); without one the fields start empty. */
export type NativeManageInitial = { host: string; port: number; user: string };

/** An offline remote row's 「管理（SSH）」: the manage window over the host's saved SSH target, unfilled without one. */
export async function openNativeManage(trigger: HTMLButtonElement, name: string, initial?: NativeManageInitial, savedHostId?: string) {
  const { NativeManageWindow } = await import('../renderer/settings/NativeManageWindow.tsx');
  if ((trigger.disabled && trigger.dataset.busy !== 'true') || document.hidden || document.getElementById('native-manage-dialog')) return;
  const container = document.createElement('div');
  container.id = 'native-manage-dialog';
  document.body.append(container);
  const root = createRoot(container);
  const close = () => {
    root.unmount();
    container.remove();
    trigger.focus();
  };
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<NativeManageWindow bridge={setup} ssh={setup} entry={{ name, online: false }} initial={initial} savedHostId={savedHostId}
    onInstall={() => { close(); void import('./native-setup.tsx').then(({ openNativeSetup }) => openNativeSetup(trigger, initial)); }}
    onClose={close} />);
}

/** The install wizard's own session handed over from its completion or failure page: the manage window starts
 * inside it and leaves it open (the wizard dialog still owns the session). */
export async function openNativeManageSession(trigger: HTMLButtonElement, name: string, session: string) {
  const { NativeManageWindow } = await import('../renderer/settings/NativeManageWindow.tsx');
  if ((trigger.disabled && trigger.dataset.busy !== 'true') || document.hidden || document.getElementById('native-manage-dialog')) return;
  const container = document.createElement('div');
  container.id = 'native-manage-dialog';
  document.body.append(container);
  const root = createRoot(container);
  const close = () => {
    root.unmount();
    container.remove();
    trigger.focus();
  };
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<NativeManageWindow bridge={setup} ssh={setup} entry={{ name, online: true }} attached={{ session }} onClose={close} />);
}
