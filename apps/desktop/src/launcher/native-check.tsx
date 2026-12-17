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
  const target = await window.polyforgeLauncher.manageWorkstation(row.id).catch(() => null);
  root.render(<HostCheckWindow bridge={setup} ssh={setup} savedHostId={row.id} initial={target ?? undefined} name={row.name}
    entryDown={row.status !== 'online'}
    onManage={() => {
      close();
      void import('./native-manage.tsx').then(({ openNativeManage }) => openNativeManage(trigger, row.name, target ?? undefined));
    }}
    onStarted={async () => {
      await window.polyforgeLauncher.refreshWorkstations().catch(() => {});
      try {
        const result = await window.polyforgeLauncher.openWorkstation(row.id);
        if (!result.ok) return result.message;
      } catch {
        return '无法打开主机，请重试。';
      }
      close();
    }}
    onClose={close} />);
}
