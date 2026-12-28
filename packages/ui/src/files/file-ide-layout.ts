// The split needs room for both minimums: a tree row (icon, a 12px name of ~15 characters, two levels of 14px indent)
// at 160px; and the file at 360px, its 28px bar (~210px of buttons) plus ~40 columns of 12px code beside the line
// numbers.
export const fileTreeMin = 160;
export const fileViewMin = 360;
export const fileSplitMin = fileTreeMin + fileViewMin;
/** Must agree with app-shell.css @media (max-width: 700px). */
const phoneViewport = 700;
const treeDefaultMax = 280;

export type FileIdeLayout = { split: false } | { split: true; treeWidth: number; treeMin: number; treeMax: number };

const clamp = (min: number, value: number, max: number) => Math.round(Math.max(min, Math.min(value, max)));

export function fileIdeLayout(panelWidth: number, viewport: number, savedTreeWidth?: number): FileIdeLayout {
  if (viewport <= phoneViewport || panelWidth < fileSplitMin) return { split: false };
  const treeMax = Math.round(panelWidth - fileViewMin);
  const treeWidth = clamp(fileTreeMin, savedTreeWidth ?? clamp(fileTreeMin, panelWidth * .3, treeDefaultMax), treeMax);
  return { split: true, treeWidth, treeMin: fileTreeMin, treeMax };
}

/** Only that container moves, never the page around it. */
export function scrollIntoContainer(element: Element, selector: string): void {
  const container = element.closest<HTMLElement>(selector);
  if (!container) return;
  const box = element.getBoundingClientRect();
  const frame = container.getBoundingClientRect();
  if (box.top >= frame.top && box.bottom <= frame.bottom) return;
  container.scrollTop += box.top - frame.top - (frame.height - box.height) / 2;
}
