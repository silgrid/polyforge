export const rightSidebarMin = 280;
const centerMin = 340;
const railHandle = 5;

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

export function rightSidebarMax(viewport: number, leftWidth: number): number {
  return Math.round(Math.max(rightSidebarMin, Math.min(viewport * .6, viewport - leftWidth - railHandle - centerMin)));
}

const defaultMin = 560;
const defaultShare = .36;

export function shownRightSidebarWidth(viewport: number, leftWidth: number, saved: number | undefined): number {
  const max = rightSidebarMax(viewport, leftWidth);
  return clamp(rightSidebarMin, saved ?? Math.max(defaultMin, viewport * defaultShare), max);
}
