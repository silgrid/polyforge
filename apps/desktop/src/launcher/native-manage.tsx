import '../renderer/workstations.css';
import { mountDialog } from './dialog-mount.ts';

export type NativeManageInitial = { host: string; port: number; user: string };

/** Without a saved target the fields start empty. */
export async function openNativeManage(trigger: HTMLButtonElement, name: string, initial?: NativeManageInitial) {
  const { NativeManageWindow } = await import('../renderer/settings/NativeManageWindow.tsx');
  const dialog = mountDialog(trigger, 'native-manage-dialog');
  if (!dialog) return;
  const { root, close } = dialog;
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<NativeManageWindow bridge={setup} ssh={setup} entry={{ name }} initial={initial}
    onInstall={() => { close(); void import('./native-setup.tsx').then(({ openNativeSetup }) => openNativeSetup(trigger, initial)); }}
    onClose={close} />);
}

/** The install wizard's own session: the manage window starts inside it and leaves it open, as the wizard still owns it. */
export async function openNativeManageSession(trigger: HTMLButtonElement, name: string, session: string) {
  const { NativeManageWindow } = await import('../renderer/settings/NativeManageWindow.tsx');
  const dialog = mountDialog(trigger, 'native-manage-dialog');
  if (!dialog) return;
  const { root, close } = dialog;
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<NativeManageWindow bridge={setup} ssh={setup} entry={{ name }} attached={{ session }} onClose={close} />);
}
