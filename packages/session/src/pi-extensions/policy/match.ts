// Imports nothing: pi loads it from the station's own directory, and access/actions.ts imports it too, so both match alike.

/** Quotes are stripped, wrappers and assignments dropped. */
export interface SegmentWords {
  readonly argv: readonly string[];
}

/** Every caller must pass the same parseCommandSegments. */
export type Segmenter = (command: string, startDir: string) => readonly SegmentWords[];

/** Structurally the access package's ExpandedAction. */
export interface GlobAction {
  readonly action: string;
  readonly globs: readonly string[];
}

/** `segment` is its words joined by one space. */
export interface GlobHit {
  readonly action: string;
  readonly segment: string;
  readonly glob: string;
}

/** `*` is any run of characters (none included), every other character literal; the whole text must match. */
export function globMatches(glob: string, text: string): boolean {
  const body = glob.split('*').map(part => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`, 's').test(text);
}

// As the guard's lexer reads it back as one word.
function requote(word: string): string {
  if (/^[A-Za-z0-9_./=:@%+,~^-]+$/.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  return `"${word.replace(/[\\"$`]/g, '\\$&')}"`;
}

/**
 * Each segment's words joined by one space. A leading nohup, the one wrapper the segmenter keeps, is dropped and the rest
 * read again, so `nohup timeout 5 git push` is `git push`.
 */
export function segmentsWith(segmenter: Segmenter, command: string): string[] {
  const out: string[] = [];
  for (const { argv } of segmenter(command, '/')) {
    let words = argv;
    if (words[0] === 'nohup') {
      while (words[0] === 'nohup') words = words.slice(1);
      out.push(...segmentsWith(segmenter, words.map(requote).join(' ')));
      continue;
    }
    if (words.length > 0) out.push(words.join(' '));
  }
  return out;
}

/** Each action once, with the first segment and glob that hit it, in the list's order. */
export function matchWith(segmenter: Segmenter, command: string, actions: readonly GlobAction[]): GlobHit[] {
  const segments = segmentsWith(segmenter, command);
  const hits: GlobHit[] = [];
  for (const { action, globs } of actions) {
    hit: for (const segment of segments) {
      for (const glob of globs) {
        if (globMatches(glob, segment)) {
          hits.push({ action, segment, glob });
          break hit;
        }
      }
    }
  }
  return hits;
}
