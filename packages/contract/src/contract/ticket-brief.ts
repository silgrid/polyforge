import { trimSpace } from '../whitespace.ts';
import { analysisText } from './analysis-section.ts';

/** The three plain-language lines a ticket opens with. */
export interface TicketBrief {
  what: string;
  why: string;
  after: string;
}

const lineRe = {
  what: /^\*\*做什么：\*\*[\t ]*(.+)$/,
  why: /^\*\*为什么：\*\*[\t ]*(.+)$/,
  after: /^\*\*做完后：\*\*[\t ]*(.+)$/,
};

/** Reads the three lines from block; missing or blank any one gives null. */
function parseBrief(block: string): TicketBrief | null {
  const out: Partial<TicketBrief> = {};
  for (const raw of block.split('\n')) {
    const line = trimSpace(raw);
    for (const key of ['what', 'why', 'after'] as const) {
      if (out[key] !== undefined) continue;
      const m = lineRe[key].exec(line);
      if (m !== null) out[key] = trimSpace(m[1]!);
    }
  }
  return out.what && out.why && out.after ? { what: out.what, why: out.why, after: out.after } : null;
}

/** briefOf: the brief at the start of `## 分析` (before its first `###`), else the one above the ticket's first `##`. */
export function briefOf(content: string): TicketBrief | null {
  const { text, found } = analysisText(content);
  if (found) {
    const opening = text.split('\n');
    const at = opening.findIndex((l) => trimSpace(l).startsWith('###'));
    const brief = parseBrief((at < 0 ? opening : opening.slice(0, at)).join('\n'));
    if (brief !== null) return brief;
  }
  const top: string[] = [];
  for (const raw of content.split('\n')) {
    if (trimSpace(raw).startsWith('## ')) break;
    top.push(raw);
  }
  return parseBrief(top.join('\n'));
}
