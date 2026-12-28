import mermaid from 'mermaid';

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
    // mermaid 12 lays out with ELK by default, and elkjs (EPL-2.0 OR GPL-3.0) must not ship.
    layout: 'dagre',
    htmlLabels: false,
    fontFamily: font,
    themeVariables: { fontFamily: font },
  });
  // The CSP drops mermaid's <style> while it measures: the stage carries that font through the CSSOM.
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

/** One at a time: mermaid's configuration is global. */
export function renderMermaid(code: string, dark: boolean, width = 800): Promise<string> {
  const result = queue.then(() => render(code, dark, Math.max(320, Math.round(width))));
  queue = result.catch(() => undefined);
  return result;
}
