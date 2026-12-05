// The client's one window and the pages in it (index.ts): every host's page and the launcher are WebContentsViews of a
// single BaseWindow. One page at a time is attached, on top and visible. A page that loads is attached too, hidden at
// the bottom and at full size, so it lays out as it will show (a detached view lays out at width 0, electron#44590).
// Every other page is detached and kept: a detached page never takes the window's drag regions or keyboard, and reports
// itself hidden. Keep this module free of Electron runtime imports: index.ts hands it the window, the tests a stand-in.
import type { BaseWindow, Rectangle, WebContentsView } from 'electron';

export type Stage = {
  readonly window: BaseWindow;
  /** Attaches `view` hidden at the bottom, at full size, to load there; the page on top stays shown. */
  stage(view: WebContentsView): void;
  /**
   * Shows `view`: full size, on top, visible and focused; only then is every other page detached, so no frame is
   * empty. A page still loading stays attached under it.
   */
  show(view: WebContentsView): void;
  /** Detaches `view` and closes its page: a BaseWindow closes none of its views' pages itself. */
  close(view: WebContentsView): void;
  /** The window's and every page's background, an opaque colour (a transparent view repaints badly, electron#42335). */
  setBackground(color: string): void;
};

export function createStage(window: BaseWindow, background: string): Stage {
  const root = window.contentView;
  /** Every page this stage was given and has not closed, attached or not. */
  const views = new Set<WebContentsView>();
  const loading = new Set<WebContentsView>();
  let color = background;
  const full = (): Rectangle => {
    const [width, height] = window.getContentSize();
    return { x: 0, y: 0, width, height };
  };
  // Attached pages follow the window; a detached one gets the size when it shows again.
  const layout = () => {
    if (window.isDestroyed()) return;
    const bounds = full();
    for (const view of [...root.children]) view.setBounds(bounds);
  };
  window.on('resize', layout);
  window.on('enter-full-screen', layout);
  window.on('leave-full-screen', layout);
  window.setBackgroundColor(color);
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
      if (!window.isDestroyed() && root.children.includes(view)) root.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    },
    setBackground(next) {
      color = next;
      if (!window.isDestroyed()) window.setBackgroundColor(next);
      for (const view of views) view.setBackgroundColor(next);
    },
  };
}
