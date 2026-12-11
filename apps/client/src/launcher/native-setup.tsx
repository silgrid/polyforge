import { createRoot } from 'react-dom/client';
import '../renderer/workstations.css';

export async function openNativeSetup(trigger: HTMLButtonElement) {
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
  root.render(<NativeRemoteDialog bridge={setup} ssh={setup} installOnly onClose={close} />);
}
