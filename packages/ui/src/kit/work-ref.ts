import type { Parent, PhrasingContent, Root, RootContent } from 'mdast';

const project = '[A-Za-z0-9][A-Za-z0-9_.-]{0,127}';
const inProse = new RegExp(`(?<![\\w#/&@:.-])(${project})?#([1-9][0-9]{0,8})(?![\\w#])`, 'g');

export type WorkItemPlace = { profile?: string; project?: string; slug?: string };
export type OpenWorkItem = (wi: string, at?: WorkItemPlace) => void;
export type WorkRefPiece = { text: string; ref?: never } | { text: string; ref: string };

export function splitWorkRefs(text: string, home?: string): WorkRefPiece[] {
  const pieces: WorkRefPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(inProse)) {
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

function splitNamed(text: string, named: RegExp): WorkRefPiece[] {
  const pieces: WorkRefPiece[] = [];
  let at = 0;
  for (const match of text.matchAll(named)) {
    pieces.push({ text: text.slice(at, match.index) }, { text: match[0], ref: match[0] });
    at = match.index + match[0].length;
  }
  return [...pieces, { text: text.slice(at) }];
}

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
