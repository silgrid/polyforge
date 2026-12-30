import { readLetter } from '@polyforge/contract';

/** What the host adds stands outside the quotes: packages/messaging/src/liaison.ts writes them. */
export function writtenWords(text: string): string {
  const rows = text.split('\n'), quotes = rows.flatMap(row => row.startsWith('> ') ? [row.slice(2)] : []);
  const writer = quotes[0]!.slice(0, quotes[0]!.indexOf('：') + 1), note = rows.find(row => row.startsWith('附言：'));
  const words = quotes.map((row, at) => row.startsWith(writer) ? `${at ? '\n' : ''}${row.slice(writer.length)}` : row).join('\n');
  return note ? `${words}\n\n${note}` : words;
}

export function learningOf(text: string): string | undefined {
  const project = /^learn:[^:]*?__([^:]+):/.exec(readLetter(text)?.id ?? '')?.[1];
  return project && decodeURIComponent(project);
}

export const passedTo = (command: string): string[] =>
  [...command.matchAll(/\bmsg pass\b[^\n;&|]*? --to[ =]["']?(?:agent|session):([\w-]+)/gu)].map(([, id]) => id!);
