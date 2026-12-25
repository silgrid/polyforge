// Markdown where there is room for one line and no marks: a list's row, a title.

/** A line that only draws something: a rule, or the row under a table's head. */
const drawn = /^(?:([-*_])(?:\s*\1){2,}|\|?\s*:?-+:?\s*(?:\|\s*(?::?-+:?\s*)?)+)$/;
/** What opens a quote, a heading, a list's item; a list's number stays, and a work item's `#N` is no heading. */
const opening = /^(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?)*/;

/** The marks a line's text stands in, taken off as Markdown pairs them: `a_b`, `2*3` and code keep theirs. */
function unmarked(line: string) {
  const code: string[] = [];
  return line
    .replace(/(`+)(.+?)\1(?!`)/g, (_, _ticks, text: string) => `\0${code.push(text.trim()) - 1}\0`)
    .replace(/!?\[([^[\]]*)\]\([^()\s]*\)/g, '$1')
    .replace(/~~(?=[^\s~])([^~]*[^\s~])~~/g, '$1')
    .replace(/(?<![\w*])\*(?=[^\s*])([^*]*[^\s*])\*(?![\w*])/g, '$1')
    .replace(/(\*{2,3})(?=[^\s*])([^*]*[^\s*])\1/g, '$2')
    .replace(/(?<![\p{L}\p{N}_])(__?)(?=[^\s_])([^_]*[^\s_])\1(?![\p{L}\p{N}_]|\.\w)/gu, '$2')
    // A text cut short has lost what closes its bold; one run together has its headings in the middle.
    .replace(/(?<![\w*])\*\*(?=[^\s*])/g, '')
    .replace(/(?<=\s)#{2,6}\s+/g, '')
    .replace(/\0(\d+)\0/g, (_, n) => code[Number(n)]!);
}

/** The lines of `text` that have something to read, without Markdown's marks; those of a code block as they are. */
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

/** What a text is called where only one line of it shows. */
export const plainTitle = (text: string) => plainLines(text)[0] ?? text;
