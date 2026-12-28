export const screens = [
  { name: '普通屏', deviceScaleFactor: 1, scale: 13 / 12, standard: true },
  { name: '高清屏', deviceScaleFactor: 2, scale: 1, standard: false },
] as const;
export type Screen = (typeof screens)[number];

export const px = (screen: Screen, design: number) => `${Number((design * screen.scale).toFixed(4))}px`;

export const fontSize = (screen: Screen, design: number) =>
  screen.standard && design < 11 ? `${Number(Math.max(11, design * screen.scale).toFixed(4))}px` : px(screen, design);

export function fontWeight(screen: Screen, design: number, size: number) {
  if (!screen.standard || size > 13) return `${Math.min(design, 500)}`;
  return design >= 700 ? '500' : design >= 500 && design <= 650 ? '400' : `${design}`;
}
