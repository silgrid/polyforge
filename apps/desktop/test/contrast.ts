// The contrast of a text with what is really painted behind it: on a see-through, blurred surface the styles alone do
// not say the colour, so the text turns transparent, the page is captured, and the worst pixel behind it counts.
import type { Locator } from '@playwright/test';

export interface Contrast { text: string; ratio: number }

/** WCAG's ratio of every visible text inside `root`, the lowest first. */
export async function contrasts(root: Locator): Promise<Contrast[]> {
  const page = root.page();
  const hidden = await root.evaluateHandle(element => {
    const canvas = document.createElement('canvas').getContext('2d')!;
    const found = [...element.querySelectorAll('*'), element].flatMap(part => {
      const nodes = [...part.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && node.textContent!.trim());
      if (!nodes.length || !part.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [];
      const range = document.createRange();
      range.selectNodeContents(nodes[0]!);
      const { x, y, width, height } = range.getClientRects()[0] ?? new DOMRect();
      // What is really there: not scrolled out of the surface, nor under something else.
      const top = document.elementFromPoint(x + width / 2, y + height / 2);
      if (width < 2 || height < 2 || !top || !part.contains(top)) return [];
      canvas.fillStyle = getComputedStyle(part).color;
      canvas.fillRect(0, 0, 1, 1);
      return [{ text: nodes[0]!.textContent!.trim().slice(0, 24), colour: [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3), x, y, width, height }];
    });
    // Through the style object: the page's CSP takes no style element.
    const parts = [element, ...element.querySelectorAll('*')].filter(part => part instanceof HTMLElement);
    const styles = parts.map(part => part.style.cssText);
    for (const part of parts) {
      part.style.setProperty('transition', 'none', 'important');
      part.style.setProperty('color', 'transparent', 'important');
    }
    return { found, restore: () => parts.forEach((part, i) => { part.style.cssText = styles[i]!; }) };
  });
  const texts = await hidden.evaluate(({ found }) => found);
  const shot = (await page.screenshot({ animations: 'disabled', scale: 'css' })).toString('base64');
  await hidden.evaluate(({ restore }) => restore());
  return page.evaluate(async ([data, texts]) => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))]));
    const canvas = new OffscreenCanvas(image.width, image.height).getContext('2d')!;
    canvas.drawImage(image, 0, 0);
    const light = (rgb: ArrayLike<number>) => [.2126, .7152, .0722].reduce((sum, part, i) => {
      const value = rgb[i]! / 255;
      return sum + part * (value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    }, 0);
    return texts.map(({ text, colour, x, y, width, height }) => {
      const { data: pixels } = canvas.getImageData(Math.ceil(x), Math.ceil(y), Math.max(1, Math.floor(width) - 1), Math.max(1, Math.floor(height) - 1));
      let ratio = 21;
      for (let at = 0; at < pixels.length; at += 4) {
        const [high, low] = [light(colour), light(pixels.subarray(at, at + 3))].sort((a, b) => b - a) as [number, number];
        ratio = Math.min(ratio, (high + .05) / (low + .05));
      }
      return { text, ratio: Number(ratio.toFixed(2)) };
    }).sort((a, b) => a.ratio - b.ratio);
  }, [shot, texts] as const);
}
