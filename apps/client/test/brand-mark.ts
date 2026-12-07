import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import type { Locator } from '@playwright/test';

// The sidebar's brand block (App.tsx .shell-brand) as the owner's icon draws it (apps/brand, owner 2026-12-04): at 30 px
// (owner 12-05: 25 px and 20% more) the small master (stem and ring), beside the name, centred on the name and version
// lines together, the block as tall as the toolbar and the session tab bar together (owner 12-05) — a phone's drawer
// gives it a height of its own (52 px, owner 12-05 second round).
// A desktop's icon is 15% larger than that, 34.5 px; a phone's drawer keeps 30 px.
const small = readFileSync('../brand/icon-small.svg', 'utf8').trim();

/** The SVG a data: URL carries (Vite inlines a small asset as one, quotes as '). */
function svgOf(src: string) {
  const base64 = 'data:image/svg+xml;base64,';
  if (src.startsWith(base64)) return Buffer.from(src.slice(base64.length), 'base64').toString('utf8').trim();
  expect(src.startsWith('data:image/svg+xml,'), src).toBe(true);
  return decodeURIComponent(src.slice('data:image/svg+xml,'.length)).replaceAll("'", '"');
}

export async function expectBrandMark(brand: Locator, { height, size = 34.5 }: { height?: number; size?: number } = {}) {
  const mark = brand.locator('img.shell-brand-mark');
  await expect(mark).toHaveCount(1);
  await expect(mark).toHaveAttribute('alt', '');
  expect(svgOf((await mark.getAttribute('src'))!)).toBe(small);
  await expect.poll(() => mark.evaluate(image => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0)).toBe(true);
  const row = (await brand.boundingBox())!;
  const icon = (await mark.boundingBox())!;
  const name = (await mark.locator('xpath=following-sibling::div[1]').boundingBox())!;
  expect([icon.width, icon.height]).toEqual([size, size]);
  const tall = height ?? await brand.evaluate(node => {
    const shell = getComputedStyle(node.closest('.app-shell')!);
    return parseFloat(shell.getPropertyValue('--shell-toolbar-height')) + parseFloat(shell.getPropertyValue('--shell-tabs-height'));
  });
  expect(row.height).toBe(tall);
  // Centred on the name (and its version line, when there is one) — its box and the glyphs' own height from the name's
  // top to the version's bottom alike —, the name 8 px after it, all inside the row.
  expect(Math.abs((icon.y + icon.height / 2) - (name.y + name.height / 2))).toBeLessThanOrEqual(1);
  const glyphs = await mark.locator('xpath=following-sibling::div[1]').evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()];
    return { top: Math.min(...lines.map(line => line.top)), bottom: Math.max(...lines.map(line => line.bottom)) };
  });
  expect(Math.abs((icon.y + icon.height / 2) - (glyphs.top + glyphs.bottom) / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(name.x - (icon.x + icon.width) - 8)).toBeLessThanOrEqual(0.5);
  expect(icon.y).toBeGreaterThanOrEqual(row.y);
  expect(icon.y + icon.height).toBeLessThanOrEqual(row.y + row.height);
}
