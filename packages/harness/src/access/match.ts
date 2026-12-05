// match.ts — the command matcher itself (polyforge#286 dev.31 AUTH-CORE; auth-model §1.1): glob matching and the
// segment walk, given a segmenter. A leaf with no import at all, so a process that cannot reach this package (the Pi
// policy extension, the step guard — both loaded by pi from their own directory) can be handed a generated copy of
// this file next to a generated copy of the guard's rules.ts and match exactly as the station does; actions.ts binds
// it to the guard's parseCommandSegments. harness/test/access/actions.test.ts keeps it import-free.

/** One segment as the segmenter gives it: its command words (quotes stripped, wrappers and assignments dropped). */
export interface SegmentWords {
  readonly argv: readonly string[];
}

/** The segmenter: the step guard's parseCommandSegments (packages/pf-engine/stepagentassets/extensions/guard/rules.ts). */
export type Segmenter = (command: string, startDir: string) => readonly SegmentWords[];

/** An action with its globs (structurally the package's ExpandedAction). */
export interface GlobAction {
  readonly action: string;
  readonly globs: readonly string[];
}

/** One action hit: the segment (its words joined by one space) and the glob that hit it. */
export interface GlobHit {
  readonly action: string;
  readonly segment: string;
  readonly glob: string;
}

/** Whether a glob matches the whole text: `*` any run of characters (none included), every other character literal. */
export function globMatches(glob: string, text: string): boolean {
  const body = glob.split('*').map(part => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`, 's').test(text);
}

// A word as the guard's lexer reads it back as one word: bare when it holds only plain characters, else quoted.
function requote(word: string): string {
  if (/^[A-Za-z0-9_./=:@%+,~^-]+$/.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  return `"${word.replace(/[\\"$`]/g, '\\$&')}"`;
}

/**
 * The command's segments as the matcher sees them: each segment's words joined by one space. A leading nohup (the one
 * wrapper the guard keeps: its detach rule needs to see it) is dropped and the rest read again by the same segmenter,
 * so `nohup timeout 5 git push` is `git push`.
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

/** The actions a command hits: each action once, with the first segment and glob that hit it, in the list's order. */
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
