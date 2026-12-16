import { createRoot } from 'react-dom/client';
import '../renderer/workstations.css';

/** The SSH target to prefill the window with (an offline row's 「管理（SSH）」); without one the fields start empty. */
export type NativeManageInitial = { host: string; port: number; user: string };

/** An offline remote row's 「管理（SSH）」: the manage window over the host's saved SSH target, unfilled without one. */
export async function openNativeManage(trigger: HTMLButtonElement, name: string, initial?: NativeManageInitial) {
  const { NativeManageWindow } = await import('../renderer/settings/NativeManageWindow.tsx');
  if (trigger.disabled || document.hidden || document.getElementById('native-manage-dialog')) return;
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
  root.render(<NativeManageWindow bridge={setup} ssh={setup} entry={{ name, online: false }} initial={initial}
    onInstall={() => { close(); void import('./native-setup.tsx').then(({ openNativeSetup }) => openNativeSetup(trigger)); }}
    onClose={close} />);
}
