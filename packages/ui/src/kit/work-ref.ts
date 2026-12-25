// Work-item references in Markdown prose (`#N`, `project#N`): on the work page they open that work item
// (SafeSessionMarkdown.tsx's WorkRefs). A bare `#N` names the project of the text it stands in; where no project is
// known (a session's reply) only `project#N` is one.
import type { Parent, PhrasingContent, Root, RootContent } from 'mdast';

/** A project name as the host takes one (data-scope.ts projectName). */
const project = '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}';
// Not inside a word, a path, an address or an entity (nothing of these just before it); the number ends at a non-word.
const inProse = new RegExp(`(?<![\\w#/&@:.-])(${project})?#([1-9][0-9]{0,8})(?![\\w#])`, 'g');

export type WorkRefPiece = { text: string; ref?: never } | { text: string; ref: string };

/** `text` cut into plain pieces and references, in order; `ref` is the `project#seq` a reference names. */
export function splitWorkRefs(text: string, home?: string): WorkRefPiece[] {
  const pieces: WorkRefPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(inProse)) {
    // A project ending in `.` or `-` is a sentence's punctuation before a bare reference.
    let named: string | undefined = match[1];
    let start = match.index;
    if (named !== undefined && /[.-]$/.test(named)) {
      start += named.length;
      named = undefined;
    }
    if (named === undefined && home === undefined) continue;
    if (start > at) pieces.push({ text: text.slice(at, start) });
    const shown = text.slice(start, match.index + match[0].length);
    pieces.push({ text: shown, ref: `${named ?? home}#${match[2]}` });
    at = match.index + match[0].length;
  }
  if (at < text.length || !pieces.length) pieces.push({ text: text.slice(at) });
  return pieces;
}

/** `text` cut the same way at each match of `named`, a pattern of whole references. */
function splitNamed(text: string, named: RegExp): WorkRefPiece[] {
  const pieces: WorkRefPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(named)) {
    pieces.push({ text: text.slice(at, match.index) }, { text: match[0], ref: match[0] });
    at = match.index + match[0].length;
  }
  return [...pieces, { text: text.slice(at) }];
}

/**
 * A remark plugin: the references in the text become `<span data-work-ref="project#seq">` (no raw HTML can make one,
 * as ReactMarkdown escapes it); a link's text and code are left alone. With `named` only what it matches is one.
 */
export function remarkWorkRefs({ project: home, named }: { project?: string; named?: RegExp }) {
  return (tree: Root) => visit(tree, text => named ? splitNamed(text, named) : splitWorkRefs(text, home));
}

function visit(node: Parent, split: (text: string) => WorkRefPiece[]): void {
  const children: RootContent[] = [];
  for (const child of node.children) {
    if (child.type === 'text') {
      for (const piece of split(child.value)) {
        children.push(piece.ref !== undefined
          ? { type: 'text', value: piece.text, data: { hName: 'span', hProperties: { dataWorkRef: piece.ref } } } satisfies PhrasingContent
          : { type: 'text', value: piece.text });
      }
      continue;
    }
    if (child.type !== 'link' && child.type !== 'linkReference' && 'children' in child) visit(child, split);
    children.push(child);
  }
  node.children = children as typeof node.children;
}
