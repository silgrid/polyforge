export const rightSidebarMin = 280;
const centerMin = 340;

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

export function rightSidebarMax(viewport: number, leftWidth: number): number {
  return Math.round(Math.max(rightSidebarMin, Math.min(viewport * .6, viewport - leftWidth - centerMin)));
}

const defaultMin = 560;
const defaultShare = .36;

export function shownRightSidebarWidth(viewport: number, leftWidth: number, saved: number | undefined): number {
  const max = rightSidebarMax(viewport, leftWidth);
  return clamp(rightSidebarMin, saved ?? Math.max(defaultMin, viewport * defaultShare), max);
}

const narrowPanelFloatMinMain = 701;

export function rightPanelLayout(viewport: number, railWidth: number, rightWidth: number, open: boolean, phone: boolean): {
  full: boolean; cover: number; centerInert: boolean;
} {
  if (phone) return { full: false, cover: 0, centerInert: open && viewport <= 1000 };
  if (viewport > 1000) return { full: false, cover: open ? rightWidth : 0, centerInert: false };
  const mainWidth = viewport > 760 ? viewport - railWidth : viewport;
  if (mainWidth >= narrowPanelFloatMinMain) return { full: false, cover: open ? 460 : 0, centerInert: false };
  return { full: true, cover: 0, centerInert: open };
}
