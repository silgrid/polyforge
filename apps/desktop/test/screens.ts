// The two kinds of screen the interface type differs on (renderer/style.css, renderer/screen-density.ts), each at its
// default 界面字号: a 高清屏 (device scale 2) shows the design, nothing over 500; a 普通屏 (1) multiplies the design's px font sizes and
// form-control heights by 13/12, draws no text under 11px, and turns small text's 500–650 weights to 400 and its
// bold to 500. A spec checking the design's type or geometry runs once on each, its expected values through these.
export const screens = [
  { name: '普通屏', deviceScaleFactor: 1, scale: 13 / 12, standard: true },
  { name: '高清屏', deviceScaleFactor: 2, scale: 1, standard: false },
] as const;
export type Screen = (typeof screens)[number];

/** A design length scaled for the screen, as getComputedStyle writes it (at most four decimals). */
export const px = (screen: Screen, design: number) => `${Number((design * screen.scale).toFixed(4))}px`;

/** A design font size as the screen shows it: scaled, and on a 普通屏 never under 11px. */
export const fontSize = (screen: Screen, design: number) =>
  screen.standard && design < 11 ? `${Number(Math.max(11, design * screen.scale).toFixed(4))}px` : px(screen, design);

/** A design font weight as the screen shows it on text of `size` design px. */
export function fontWeight(screen: Screen, design: number, size: number) {
  if (!screen.standard || size > 13) return `${Math.min(design, 500)}`;
  return design >= 700 ? '500' : design >= 500 && design <= 650 ? '400' : `${design}`;
}
