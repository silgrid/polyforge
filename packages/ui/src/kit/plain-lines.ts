const drawn = /^(?:([-*_])(?:\s*\1){2,}|\|?\s*:?-+:?\s*(?:\|\s*(?::?-+:?\s*)?)+)$/;
const opening = /^(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)*/;

function unmarked(line: string) {
  const code: string[] = [];
  return line
    .replace(/(`+)(.+?)\1(?!`)/g, (_, _ticks, text: string) => `\0${code.push(text.trim()) - 1}\0`)
    .replace(/!?\[([^[\]]*)\]\([^()\s]*\)/g, '$1')
    .replace(/~~(?=[^\s~])([^~]*[^\s~])~~/g, '$1')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\w*])/g, '$1')
    .replace(/(\*{2,3})(?=[^\s*])([^*]*[^\s*])\1/g, '$2')
    .replace(/(?<![\p{L}\p{N}_])(__?)(?=[^\s_])([^_]*[^\s_])\1(?![\p{L}\p{N}_]|\.\w)/gu, '$2')
    .replace(/(?<![\w*])\*\*(?=[^\s*])/g, '')
    .replace(/(?<=\s)#{2,6}\s+/g, '')
    .replace(/\0(\d+)\0/g, (_, n) => code[Number(n)]!);
}

export function plainLines(text: string): string[] {
  let inCode = false;
  return text.split('\n').map(raw => {
    const line = raw.trim();
    if (/^(?:```[^`]*$|~~~)/.test(line)) {
      inCode = !inCode;
      return '';
    }
    if (inCode) return line;
    if (drawn.test(line)) return '';
    return unmarked(/^\|.*\|$/.test(line) ? line.split('|').map(cell => cell.trim()).filter(Boolean).join(' ') : line.replace(opening, ''));
  }).filter(Boolean);
}

export const plainTitle = (text: string) => plainLines(text)[0] ?? text;
