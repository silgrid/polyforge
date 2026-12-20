import '../renderer/workstations.css';
import { mountDialog } from './dialog-mount.ts';

/** The SSH target to prefill the dialog with (an offline row's 「管理（SSH）」); without one the dialog starts empty. */
export type NativeSetupInitial = { host?: string; port?: number; user?: string; savedId?: string; repin?: boolean };

export async function openNativeSetup(trigger: HTMLButtonElement, initial?: NativeSetupInitial) {
  const { NativeRemoteDialog } = await import('../renderer/settings/NativeRemoteDialog.tsx');
  const dialog = mountDialog(trigger, 'native-setup-dialog');
  if (!dialog) return;
  const { root, close } = dialog;
  const setup = window.polyforgeLauncher.nativeSetup;
  const prefill = initial && initial.host !== undefined && initial.port !== undefined && initial.user !== undefined
    ? { host: initial.host, port: initial.port, user: initial.user } : undefined;
  root.render(<NativeRemoteDialog bridge={setup} ssh={setup} initial={prefill} initialSavedId={initial?.savedId} autoCloseOnOpen onClose={close}
    onManage={(name, session) => {
      void import('./native-manage.tsx').then(({ openNativeManageSession }) => openNativeManageSession(trigger, name, session));
    }} />);
}
