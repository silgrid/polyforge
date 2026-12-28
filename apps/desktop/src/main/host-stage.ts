// A detached view lays out at width 0 (electron#44590), so a loading page is attached at the bottom, hidden.
import type { BaseWindow, Rectangle, WebContentsView } from 'electron';

export type Stage = {
  readonly window: BaseWindow;
  stage(view: WebContentsView): void;
  show(view: WebContentsView): void;
  close(view: WebContentsView): void;
  glassRail(view: WebContentsView): void;
  setBackground(color: string): void;
};

const CLEAR = '#00000000';

export function createStage(window: BaseWindow, background: string, platform: string): Stage {
  const root = window.contentView;
  const views = new Set<WebContentsView>();
  const loading = new Set<WebContentsView>();
  const glass = new Set<WebContentsView>();
  let color = background;
  const full = (): Rectangle => {
    const [width, height] = window.getContentSize();
    return { x: 0, y: 0, width, height };
  };
  const layout = () => {
    if (window.isDestroyed()) return;
    const bounds = full();
    for (const view of [...root.children]) view.setBounds(bounds);
  };
  window.on('resize', layout);
  window.on('enter-full-screen', layout);
  window.on('leave-full-screen', layout);
  // macOS gives a window back from the Dock its material late: opaque until then, or the desktop shows.
  const backdrop = () => {
    if (window.isDestroyed()) return;
    const material = platform === 'darwin' && window.isVisible() && !window.isMinimized();
    if (platform === 'darwin') window.setVibrancy(material ? 'under-window' : null);
    window.setBackgroundColor(material ? CLEAR : color);
  };
  if (platform === 'darwin') {
    window.on('minimize', backdrop);
    window.on('hide', backdrop);
    window.on('restore', backdrop);
    window.on('show', backdrop);
  }
  backdrop();
  const adopt = (view: WebContentsView) => {
    if (views.has(view)) return;
    views.add(view);
    view.setBackgroundColor(color);
  };
  return {
    window,
    stage(view) {
      adopt(view);
      loading.add(view);
      view.setBounds(full());
      view.setVisible(false);
      root.addChildView(view, 0);
    },
    show(view) {
      adopt(view);
      loading.delete(view);
      view.setBounds(full());
      // Adding an attached view again moves it to the top, the only way to reorder views.
      root.addChildView(view);
      view.setVisible(true);
      view.webContents.focus();
      for (const other of [...root.children]) {
        if (other !== view && !loading.has(other as WebContentsView)) root.removeChildView(other);
      }
    },
    close(view) {
      views.delete(view);
      loading.delete(view);
      glass.delete(view);
      if (!window.isDestroyed() && root.children.includes(view)) root.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    },
    glassRail(view) {
      glass.add(view);
      view.setBackgroundColor(CLEAR);
    },
    setBackground(next) {
      color = next;
      backdrop();
      for (const view of views) if (!glass.has(view)) view.setBackgroundColor(next);
    },
  };
}
