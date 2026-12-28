export interface SegmentWords {
  readonly argv: readonly string[];
}

export type Segmenter = (command: string, startDir: string) => readonly SegmentWords[];

export interface GlobAction {
  readonly action: string;
  readonly globs: readonly string[];
}

export interface GlobHit {
  readonly action: string;
  readonly segment: string;
  readonly glob: string;
}

export function globMatches(glob: string, text: string): boolean {
  const body = glob.split('*').map(part => part.replace(/[\\^$.|?+()[\]{}]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`, 's').test(text);
}

function requote(word: string): string {
  if (/^[A-Za-z0-9_./=:@%+,~^-]+$/.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  return `"${word.replace(/[\\"$`]/g, '\\$&')}"`;
}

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
