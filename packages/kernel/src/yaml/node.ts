// node.ts — yaml.Node of gopkg.in/yaml.v3 v3.0.1 in TS (polyforge#286
// dev.29 B1): Kind and Style, the Node shape, and the Node methods the
// decoder relies on (IsZero, ShortTag, LongTag, indicatedString).
//
// Ported from yaml.go: Copyright (c) 2011-2019 Canonical Ltd, Apache-2.0.
//
// A Go nil Content and an empty one are both [] here (Node.IsZero treats
// [] as nil; every Node yaml.v3 builds has a nil Content when it has no
// children).

import { resolve, longTag, mapTag, nullTag, seqTag, shortTag, strTag } from './resolve.ts';

// Kind
export const DocumentNode = 1;
export const SequenceNode = 2;
export const MappingNode = 4;
export const ScalarNode = 8;
export const AliasNode = 16;

// Style
export const TaggedStyle = 1;
export const DoubleQuotedStyle = 2;
export const SingleQuotedStyle = 4;
export const LiteralStyle = 8;
export const FoldedStyle = 16;
export const FlowStyle = 32;

/** yaml.Node */
export interface Node {
  kind: number;
  style: number;
  tag: string;
  value: string;
  anchor: string;
  alias: Node | null;
  content: Node[];
  headComment: string;
  lineComment: string;
  footComment: string;
  line: number;
  column: number;
}

/** Node{} — the zero Node. */
export function zeroNode(): Node {
  return {
    kind: 0, style: 0, tag: '', value: '', anchor: '', alias: null, content: [],
    headComment: '', lineComment: '', footComment: '', line: 0, column: 0,
  };
}

/** *n (a Go struct copy: Content and Alias are shared, as Go's slice and pointer are). */
export function copyNode(n: Node): Node {
  return { ...n };
}

/** Node.IsZero */
export function isZeroNode(n: Node): boolean {
  return n.kind === 0 && n.style === 0 && n.tag === '' && n.value === '' && n.anchor === '' && n.alias === null &&
    n.content.length === 0 && n.headComment === '' && n.lineComment === '' && n.footComment === '' && n.line === 0 &&
    n.column === 0;
}

/** Node.LongTag */
export function nodeLongTag(n: Node): string {
  return longTag(nodeShortTag(n));
}

/** Node.ShortTag */
export function nodeShortTag(n: Node): string {
  if (indicatedString(n)) return strTag;
  if (n.tag === '' || n.tag === '!') {
    switch (n.kind) {
      case MappingNode:
        return mapTag;
      case SequenceNode:
        return seqTag;
      case AliasNode:
        if (n.alias !== null) return nodeShortTag(n.alias);
        break;
      case ScalarNode: {
        const [tag] = resolve('', n.value);
        return tag;
      }
      case 0:
        if (isZeroNode(n)) return nullTag;
        break;
    }
    return '';
  }
  return shortTag(n.tag);
}

/** Node.indicatedString */
export function indicatedString(n: Node): boolean {
  return n.kind === ScalarNode &&
    (shortTag(n.tag) === strTag ||
      (n.tag === '' || n.tag === '!') && (n.style & (SingleQuotedStyle | DoubleQuotedStyle | LiteralStyle | FoldedStyle)) !== 0);
}
