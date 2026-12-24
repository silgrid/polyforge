import '../renderer/workstations.css';
import type { AddHostDialogProps } from '../renderer/settings/AddHostDialog.tsx';
import { mountDialog } from './dialog-mount.ts';

/** The SSH target to prefill the dialog with (an offline row's 「管理（SSH）」); without one the dialog starts empty. */
export type NativeSetupInitial = { host?: string; port?: number; user?: string; savedId?: string; repin?: boolean };

/** 「添加远程主机」 passes `add`, which gives the dialog its 「连接已有主机」 tab; a saved host's wizard has none. */
export async function openNativeSetup(trigger: HTMLButtonElement, initial?: NativeSetupInitial, add?: Pick<AddHostDialogProps, 'hosts' | 'onAdded'>) {
  const { AddHostDialog } = await import('../renderer/settings/AddHostDialog.tsx');
  const dialog = mountDialog(trigger, 'native-setup-dialog');
  if (!dialog) return;
  const { root, close } = dialog;
  const setup = window.polyforgeLauncher.nativeSetup;
  const prefill = initial && initial.host !== undefined && initial.port !== undefined && initial.user !== undefined
    ? { host: initial.host, port: initial.port, user: initial.user } : undefined;
  root.render(<AddHostDialog {...add} onClose={close} wizard={{ bridge: setup, ssh: setup, initial: prefill,
    initialSavedId: initial?.savedId, autoCloseOnOpen: true, onManage: (name, session) => {
      void import('./native-manage.tsx').then(({ openNativeManageSession }) => openNativeManageSession(trigger, name, session));
    } }} />);
}
