import { createRoot } from 'react-dom/client';
import '../renderer/workstations.css';

/** The SSH target to prefill the dialog with (an offline row's 「管理（SSH）」); without one the dialog starts empty. */
export type NativeSetupInitial = { host: string; port: number; user: string };

export async function openNativeSetup(trigger: HTMLButtonElement, initial?: NativeSetupInitial) {
  const { NativeRemoteDialog } = await import('../renderer/settings/NativeRemoteDialog.tsx');
  if (trigger.disabled || document.hidden || document.getElementById('native-setup-dialog')) return;
  const container = document.createElement('div');
  container.id = 'native-setup-dialog';
  document.body.append(container);
  const root = createRoot(container);
  const close = () => {
    root.unmount();
    container.remove();
    trigger.focus();
  };
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<NativeRemoteDialog bridge={setup} ssh={setup} initial={initial} autoCloseOnOpen onClose={close}
    onManage={(name, session) => {
      void import('./native-manage.tsx').then(({ openNativeManageSession }) => openNativeManageSession(trigger, name, session));
    }} />);
}
