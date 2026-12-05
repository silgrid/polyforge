// ```mermaid fences as SVG markup (MarkdownDiagram.tsx). mermaid (MIT) is loaded on first use: this module and its
// diagram grammars are chunks of their own, so a page without a diagram never downloads them. The markup goes on
// through sanitizeSvg like any other picture.
import mermaid from 'mermaid';

/** mermaid's own default; a longer source stays source instead of becoming mermaid's "too long" picture. */
export const maxMermaidChars = 50_000;

let queue: Promise<unknown> = Promise.resolve();
let sequence = 0;

async function render(code: string, dark: boolean, width: number) {
  if (code.length > maxMermaidChars) throw new Error(`源码超过 ${maxMermaidChars.toLocaleString('zh-CN')} 字符`);
  const font = getComputedStyle(document.documentElement).fontFamily || 'sans-serif';
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    maxTextSize: maxMermaidChars,
    theme: dark ? 'dark' : 'default',
    // mermaid 12 lays out with ELK by default. elkjs is not shipped (EPL-2.0 OR GPL-3.0; 466 KB gzip against dagre's
    // 28 KB): a diagram that asks for ELK in its own config fails with 不支持 ELK 布局 (elk-unsupported.ts).
    layout: 'dagre',
    // Labels as SVG text: sanitizeSvg drops foreignObject.
    htmlLabels: false,
    fontFamily: font,
    themeVariables: { fontFamily: font },
  });
  // mermaid measures its text while it draws. The page's CSP drops the <style> it puts in the picture, so the stage
  // carries that sheet's font through the CSSOM, and the sizes match once the sheet applies in the shadow root.
  const stage = document.createElement('div');
  stage.style.cssText = 'position: fixed; inset-block-start: 0; inset-inline-start: -10000px; visibility: hidden;'
    + ' font-size: 16px;';
  stage.style.inlineSize = `${width}px`;
  stage.style.fontFamily = font;
  document.body.append(stage);
  try {
    return (await mermaid.render(`pf-mermaid-${++sequence}`, code, stage)).svg;
  } finally {
    stage.remove();
  }
}

/**
 * One fence as mermaid's (sanitised, strict) SVG markup; `width`: the room it has, which diagrams that fill their width
 * (gantt, timeline …) take. Fences render one at a time, as mermaid's configuration is global.
 */
export function renderMermaid(code: string, dark: boolean, width = 800): Promise<string> {
  const result = queue.then(() => render(code, dark, Math.max(320, Math.round(width))));
  queue = result.catch(() => undefined);
  return result;
}
