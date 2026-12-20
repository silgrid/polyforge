import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';

export type MountedDialog = { root: Root; close(): void };

/** Mounts one dialog under `document.body` with its id; a second open click mounts nothing, and closing
 * unmounts it and returns focus to `trigger`. */
export function mountDialog(trigger: HTMLButtonElement, id: string): MountedDialog | undefined {
  if ((trigger.disabled && trigger.dataset.busy !== 'true') || document.hidden || document.getElementById(id)) return;
  const container = document.createElement('div');
  container.id = id;
  document.body.append(container);
  const root = createRoot(container);
  return {
    root,
    close() {
      root.unmount();
      container.remove();
      trigger.focus();
    },
  };
}
