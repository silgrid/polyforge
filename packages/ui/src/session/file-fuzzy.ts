// The 「@」 file menu mirrors Pi's TUI: how a token starts, how entries rank and what a chosen one writes
// (`@relative/path `).

export interface AtQuery {
  start: number;
  /** Quotes stripped; may be empty. */
  query: string;
  quoted: boolean;
}

export interface FileEntry {
  /** Relative to the session's working directory, `/`-separated, no trailing slash. */
  path: string;
  isDir: boolean;
}

/**
 * The @ is at the start of the text or after whitespace, so an address like foo@bar is none; `@"my dir/fi` keeps a path
 * with spaces one token while it is being typed.
 */
export function extractAtQuery(beforeCaret: string): AtQuery | null {
  const quoted = /(?:^|\s)@"([^"\n]*)$/.exec(beforeCaret);
  if (quoted) return { start: beforeCaret.length - (quoted[1].length + 2), query: quoted[1], quoted: true };
  const plain = /(?:^|\s)@([^\s"]*)$/.exec(beforeCaret);
  return plain ? { start: beforeCaret.length - (plain[1].length + 1), query: plain[1], quoted: false } : null;
}

const depth = (path: string) => path.split('/').length - 1;

/** Shallow first, then by name: the order of an empty @'s list. */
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

// As the TUI ranks, plus a low score for letters in order, so "chinp" finds components/ChatInput.tsx. A query with a
// slash ranks the whole path, which is what drills down: after `@src/` the query prefix-matches every entry in src/ and
// not the folder itself.
function score(entry: FileEntry, query: string): number {
  const path = entry.path.toLowerCase();
  const name = query.includes('/') ? path : path.slice(path.lastIndexOf('/') + 1);
  const value = name === query ? 100 : name.startsWith(query) ? 80 : name.includes(query) ? 50
    : name !== path && path.includes(query) ? 30 : subsequence(query, path) ? 10 : 0;
  return value && entry.isDir ? value + 10 : value;
}

/** The best (`limit`) first; the index's own order for an empty query. */
export function filterFileEntries(entries: readonly FileEntry[], query: string, limit?: number): FileEntry[] {
  const lower = query.toLowerCase();
  if (!lower) return entries.slice(0, limit);
  return entries.map(entry => ({ entry, score: score(entry, lower) })).filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || depth(a.entry.path) - depth(b.entry.path) || a.entry.path.localeCompare(b.entry.path))
    .slice(0, limit).map(item => item.entry);
}

/**
 * `cursorOffset` is into `text`. A file closes the token: `@path `. A folder stays open to drill down: `@dir/`; a
 * quoted one is written closed, `@"my dir/"`, with the caret before the closing quote.
 */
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
