// The right panel's width (App.tsx, SidebarResize.tsx). Owner 12-04: it may grow to 60% of the viewport; the center (the
// conversations) keeps at least 340px beside the left rail and the rail's 5px handle; the floor stays 280px. Until it is
// dragged it opens wide enough for the files panel's two columns (file-ide-layout.ts: 520px) where the window allows it,
// one default for every tab of the panel (owner 12-04): 36% of the viewport, at least 560px (the split and 40px to spare),
// at most the maximum. So 1280 and 1440 open at 560px, 1920 at 691px, 2560 at 922px; from about 1049px down the maximum
// (the center's 340px) is below 520px and the panel opens at that maximum in one column (1024 → 495px); at 1000px and
// below the panel is an overlay of its own width (app-shell.css).
export const rightSidebarMin = 280;
const centerMin = 340;
const railHandle = 5;

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

/** The widest the right panel may be beside a left rail `leftWidth` wide. */
export function rightSidebarMax(viewport: number, leftWidth: number): number {
  return Math.round(Math.max(rightSidebarMin, Math.min(viewport * .6, viewport - leftWidth - railHandle - centerMin)));
}

const defaultMin = 560;
const defaultShare = .36;

/** The right panel's width: the default until dragged, a dragged (saved) width within the current bounds. */
export function shownRightSidebarWidth(viewport: number, leftWidth: number, saved: number | undefined): number {
  const max = rightSidebarMax(viewport, leftWidth);
  return clamp(rightSidebarMin, saved ?? Math.max(defaultMin, viewport * defaultShare), max);
}
