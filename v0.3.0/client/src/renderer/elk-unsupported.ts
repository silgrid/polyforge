// Stands in for elkjs (EPL-2.0 OR GPL-3.0-or-later), which the client does not ship: the web build
// (vite.web.config.ts) and the browser tests' build (test/serve-fixture.mjs) alias every `elkjs` import of mermaid's
// here. mermaid lays out with dagre (mermaid-render.ts); a diagram that asks for ELK fails with this one line and
// stays code.
export default class ELK {
  constructor() {
    throw new Error('不支持 ELK 布局');
  }
}
