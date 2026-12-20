import '../renderer/workstations.css';
import { mountDialog } from './dialog-mount.ts';

/** The SSH target to prefill the window with (an offline row's 「管理（SSH）」); without one the fields start empty. */
export type NativeManageInitial = { host: string; port: number; user: string };

/** An offline remote row's 「管理（SSH）」: the manage window over the host's saved SSH target, unfilled without one. */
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

/** The install wizard's own session handed over from its completion or failure page: the manage window starts
 * inside it and leaves it open (the wizard dialog still owns the session). */
export async function openNativeManageSession(trigger: HTMLButtonElement, name: string, session: string) {
  const { NativeManageWindow } = await import('../renderer/settings/NativeManageWindow.tsx');
  const dialog = mountDialog(trigger, 'native-manage-dialog');
  if (!dialog) return;
  const { root, close } = dialog;
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<NativeManageWindow bridge={setup} ssh={setup} entry={{ name }} attached={{ session }} onClose={close} />);
}
