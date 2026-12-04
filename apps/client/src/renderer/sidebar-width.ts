// The right panel's width (App.tsx, SidebarResize.tsx). Owner 12-04: it may grow to 60% of the viewport; the center (the
// conversations) keeps at least 340px beside the left rail and the rail's 5px handle. The floor stays 280px; the default
// (27% of the viewport within 300–460px) is unchanged.
export const rightSidebarMin = 280;
const centerMin = 340;
const railHandle = 5;

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

/** The widest the right panel may be beside a left rail `leftWidth` wide. */
export function rightSidebarMax(viewport: number, leftWidth: number): number {
  return Math.round(Math.max(rightSidebarMin, Math.min(viewport * .6, viewport - leftWidth - railHandle - centerMin)));
}

/** The right panel's width: the default until dragged, a dragged (saved) width within the current bounds. */
export function shownRightSidebarWidth(viewport: number, leftWidth: number, saved: number | undefined): number {
  return saved === undefined ? clamp(300, viewport * .27, 460) : clamp(rightSidebarMin, saved, rightSidebarMax(viewport, leftWidth));
}
