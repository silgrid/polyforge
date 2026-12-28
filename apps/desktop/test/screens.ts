// The two kinds of screen the interface type differs on (renderer/tokens.css, renderer/screen-density.ts): a 高清屏 (device
// scale 2) shows the design, nothing over 500; a 普通屏 (1) multiplies the design's px font sizes and form-control heights by
// 13/12, draws no text under 11px, and turns small text's 500–650 weights to 400 and its bold to 500.
export const screens = [
  { name: '普通屏', deviceScaleFactor: 1, scale: 13 / 12, standard: true },
  { name: '高清屏', deviceScaleFactor: 2, scale: 1, standard: false },
] as const;
export type Screen = (typeof screens)[number];

/** As getComputedStyle writes it (at most four decimals). */
export const px = (screen: Screen, design: number) => `${Number((design * screen.scale).toFixed(4))}px`;

export const fontSize = (screen: Screen, design: number) =>
  screen.standard && design < 11 ? `${Number(Math.max(11, design * screen.scale).toFixed(4))}px` : px(screen, design);

/** A design font weight as the screen shows it on text of `size` design px. */
export function fontWeight(screen: Screen, design: number, size: number) {
  if (!screen.standard || size > 13) return `${Math.min(design, 500)}`;
  return design >= 700 ? '500' : design >= 500 && design <= 650 ? '400' : `${design}`;
}
