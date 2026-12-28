export interface AtQuery {
  start: number;
  query: string;
  quoted: boolean;
}

export interface FileEntry {
  path: string;
  isDir: boolean;
}

export function extractAtQuery(beforeCaret: string): AtQuery | null {
  const quoted = /(?:^|\s)@"([^"\n]*)$/.exec(beforeCaret);
  if (quoted) return { start: beforeCaret.length - (quoted[1].length + 2), query: quoted[1], quoted: true };
  const plain = /(?:^|\s)@([^\s"]*)$/.exec(beforeCaret);
  return plain ? { start: beforeCaret.length - (plain[1].length + 1), query: plain[1], quoted: false } : null;
}

const depth = (path: string) => path.split('/').length - 1;

export function buildEntriesFromFiles(files: readonly string[]): FileEntry[] {
  const folders = new Set<string>();
  for (const file of files) {
    for (let slash = file.indexOf('/'); slash !== -1; slash = file.indexOf('/', slash + 1)) folders.add(file.slice(0, slash));
  }
  return [...[...folders].map(path => ({ path, isDir: true })), ...files.filter(Boolean).map(path => ({ path, isDir: false }))]
    .sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
}

function subsequence(needle: string, haystack: string): boolean {
  let found = 0;
  for (let index = 0; index < haystack.length && found < needle.length; index++) if (haystack[index] === needle[found]) found++;
  return found === needle.length;
}

function score(entry: FileEntry, query: string): number {
  const path = entry.path.toLowerCase();
  const name = query.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  const value = name === query ? 100 : name.startsWith(query) ? 80 : name.includes(query) ? 50
    : name !== path && path.includes(query) ? 30 : subsequence(query, path) ? 10 : 0;
  return value && entry.isDir ? value + 10 : value;
}

export function filterFileEntries(entries: readonly FileEntry[], query: string, limit?: number): FileEntry[] {
  const lower = query.toLowerCase();
  if (!lower) return entries.slice(0, limit);
  return entries.map(entry => ({ entry, score: score(entry, lower) })).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || depth(a.entry.path) - depth(b.entry.path) || a.entry.path.localeCompare(b.entry.path))
    .slice(0, limit).map(item => item.entry);
}

export function buildAtInsertText(path: string, isDir: boolean, forceQuotes = false): { text: string; cursorOffset: number } {
  const target = isDir ? `${path}/` : path;
  const quotes = forceQuotes || target.includes(' ');
  if (isDir) {
    const text = quotes ? `@"${target}"` : `@${target}`;
    return { text, cursorOffset: quotes ? text.length - 1 : text.length };
  }
  const text = quotes ? `@"${target}" ` : `@${target} `;
  return { text, cursorOffset: text.length };
}
