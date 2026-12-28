// The client's one window and its pages, each a WebContentsView. One page at a time is on top and visible. A page that
// loads is attached too, hidden at the bottom at full size, so it lays out as it will show (a detached view lays out at
// width 0, electron#44590). Every other page is detached and kept: it takes no drag regions or keyboard and reports itself
// hidden. No Electron runtime imports here: the tests hand it a stand-in.
import type { BaseWindow, Rectangle, WebContentsView } from 'electron';

export type Stage = {
  readonly window: BaseWindow;
  stage(view: WebContentsView): void;
    /** Every other page is detached only once `view` is on top, so no frame is empty; a loading one stays attached under it. */
  show(view: WebContentsView): void;
    /** Detaches `view` and closes its page: a BaseWindow closes none of its views' pages itself. */
  close(view: WebContentsView): void;
    /** macOS: `view`'s page draws a glass sidebar, so its background is transparent over the window's material from now on. */
  glassRail(view: WebContentsView): void;
    /** An opaque colour, for the window and every page but the ones with a glass sidebar. */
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
    // A detached page gets the size when it shows again.
  const layout = () => {
    if (window.isDestroyed()) return;
    const bounds = full();
    for (const view of [...root.children]) view.setBounds(bounds);
  };
  window.on('resize', layout);
  window.on('enter-full-screen', layout);
  window.on('leave-full-screen', layout);
    // On macOS the window is the system's under-window material under its pages. A window coming back from the Dock or
    // hiding gets the material late and would show the desktop, so until it is back it is an opaque colour.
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
