import { createRoot } from 'react-dom/client';
import '../renderer/workstations.css';
import type { LauncherWorkstation } from './bridge.ts';

/** A saved remote row's 「检查」: the status/start window over its saved SSH target, with the manage window one click away. */
export async function openNativeCheck(trigger: HTMLButtonElement, row: LauncherWorkstation) {
  const { HostCheckWindow } = await import('../renderer/settings/HostCheckWindow.tsx');
  if ((trigger.disabled && trigger.dataset.busy !== 'true') || document.hidden || document.getElementById('native-check-dialog')) return;
  const container = document.createElement('div');
  container.id = 'native-check-dialog';
  document.body.append(container);
  const root = createRoot(container);
  const close = () => {
    root.unmount();
    container.remove();
    trigger.focus();
  };
  const setup = window.polyforgeLauncher.nativeSetup;
  root.render(<HostCheckWindow bridge={setup} ssh={setup} savedHostId={row.id} name={row.name}
    entryDown={row.status !== 'online'}
    onManage={() => {
      void window.polyforgeLauncher.manageWorkstation(row.id).catch(() => null).then(target => {
        close();
        return import('./native-manage.tsx').then(({ openNativeManage }) => openNativeManage(trigger, row.name, target ?? undefined, row.id));
      }).catch(() => {});
    }}
    onStarted={() => { void window.polyforgeLauncher.refreshWorkstations().catch(() => {}); }}
    onClose={close} />);
}
