// The files panel's two layouts (FileExplorer.tsx). Wide: the tree on the left and the open file on the right, as an IDE
// shows them, a draggable divider between. Narrow, and on a phone-width page: one column, the tree a tab beside the
// file tabs. The split needs room for both minimums: a tree row (icon, a 12px name of ~15 characters, two levels of
// 14px indent) at 160px, as VS Code's side bar (170px); and the file at 360px, its 28px bar (path, 预览/源码, 下载,
// 插入草稿, ~210px of buttons) plus ~40 columns of 12px code beside the line numbers.
export const fileTreeMin = 160;
export const fileViewMin = 360;
/** The narrowest panel that splits. */
export const fileSplitMin = fileTreeMin + fileViewMin;
/** At and below this viewport width the page is a phone's (app-shell.css @media (max-width: 700px)): one column. */
const phoneViewport = 700;
const treeDefaultMax = 280;

export type FileIdeLayout = { split: false } | { split: true; treeWidth: number; treeMin: number; treeMax: number };

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

/** The layout for a panel `panelWidth` wide on a `viewport`-wide page, the tree at its dragged width when there is one. */
export function fileIdeLayout(panelWidth: number, viewport: number, savedTreeWidth?: number): FileIdeLayout {
  if (viewport <= phoneViewport || panelWidth < fileSplitMin) return { split: false };
  const treeMax = Math.round(panelWidth - fileViewMin);
  const treeWidth = clamp(fileTreeMin, savedTreeWidth ?? clamp(fileTreeMin, panelWidth * .3, treeDefaultMax), treeMax);
  return { split: true, treeWidth, treeMin: fileTreeMin, treeMax };
}

/**
 * Scrolls the nearest `selector` ancestor (a scroll container) so `element` shows, centred when it was out of sight; only
 * that container moves, never the page around it.
 */
export function scrollIntoContainer(element: Element, selector: string): void {
  const container = element.closest<HTMLElement>(selector);
  if (!container) return;
  const box = element.getBoundingClientRect();
  const frame = container.getBoundingClientRect();
  if (box.top >= frame.top && box.bottom <= frame.bottom) return;
  container.scrollTop += box.top - frame.top - (frame.height - box.height) / 2;
}
