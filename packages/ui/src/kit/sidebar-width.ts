// The center (the conversations) keeps at least 340px beside the left rail and the rail's 5px handle. Until it is
// dragged the panel opens wide enough for the files panel's two columns (file-ide-layout.ts: 520px) and 40px to spare
// where the window allows it: 1280 and 1440 open at 560px, 1920 at 691px, 2560 at 922px. From about 1049px down the
// maximum is below 520px and the panel opens at it in one column (1024 → 495px); at 1000px and below the panel is an
// overlay of its own width (app-shell.css).
export const rightSidebarMin = 280;
const centerMin = 340;
const railHandle = 5;

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

export function rightSidebarMax(viewport: number, leftWidth: number): number {
  return Math.round(Math.max(rightSidebarMin, Math.min(viewport * .6, viewport - leftWidth - railHandle - centerMin)));
}

const defaultMin = 560;
const defaultShare = .36;

/** A dragged (saved) width stays within the current bounds. */
export function shownRightSidebarWidth(viewport: number, leftWidth: number, saved: number | undefined): number {
  const max = rightSidebarMax(viewport, leftWidth);
  return clamp(rightSidebarMin, saved ?? Math.max(defaultMin, viewport * defaultShare), max);
}
