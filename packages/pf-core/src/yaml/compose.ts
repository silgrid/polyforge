// compose.ts — YAML bytes to yaml.v3's Node trees over the npm `yaml`
// parser (polyforge#286 dev.30 COMPAT; it replaced the port of yaml.v3's
// reader, scanner, parser and composer). npm `yaml` parses with the
// failsafe schema and no known tags (every scalar its source string); the
// tags are yaml.v3's own (resolve.ts), so a scalar resolves as the Go pf
// resolved it.
//
// What stays yaml.v3's: the Node shape and kinds; tags (a quoted or block
// scalar is !!str, a plain one resolves, `<<` is !!merge, an explicit tag
// is kept in its short form, its %XX escapes decoded, with TaggedStyle;
// `!` is no tag); styles; anchors and aliases; 1-based lines and columns
// counted in characters, a node starting at its anchor or tag, a block
// mapping at its first key's, a missing value (no `:` to end at) at the
// next token, a document at its first directive or token; a lone CR as a
// line break; and the refusals npm `yaml` alone lets through, kept so a
// rollback to dev.31, which refuses them too, reads every file this pf took
// (test/yaml-compose.test.ts): invalid
// UTF-8 and characters YAML does not allow, a directive other than one
// %YAML 1.1 and %TAG lines with distinct `!…!` handles (a `%` heading a
// line is one wherever it is), an anchor or alias name beyond
// [0-9A-Za-z_-], an unknown alias, a key left out before `:` (`? ` keeps
// an empty key), a tab where yaml.v3's scanner takes none (cstDefects), a
// `\u` escape naming a surrogate, `!<>`, a flow tag running into `,[]{}`,
// a flow key over a line break or 1024 characters, a `...` with no document
// before it, a later document without its `---`. What is npm `yaml`'s:
// every other syntax judgement and its message ("yaml: line N: <message>"),
// an empty value's position (after its key's `:`), and the depth a
// document may nest. Comments are not kept: nothing reads them.
//
// Documents come one at a time, as yaml.v3's Decoder reads them: a defect
// past a document's last node is the next read's — but one yaml.v3's
// scanner meets reading ahead to the next document's first token is this
// document's — so a document that parses is returned before the defect
// after it.

import { Composer, isAlias, isMap, isScalar, isSeq, LineCounter, Parser, Scalar } from 'yaml';
import type { CST, Document, ParsedNode as YNode } from 'yaml';
import { YAMLError } from './errors.ts';
import {
  AliasNode, DocumentNode, DoubleQuotedStyle, FlowStyle, FoldedStyle, LiteralStyle, MappingNode, ScalarNode, SequenceNode,
  SingleQuotedStyle, TaggedStyle, zeroNode, type Node,
} from './node.ts';
import { mapTag, mergeTag, resolve, seqTag, shortTag, strTag } from './resolve.ts';

/** The characters a YAML stream may hold (yaml.v3's reader: printable, tab, line breaks, NEL). */
const NOT_ALLOWED = /[^\t\n\r\x20-\x7e\x85\xa0-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/u;
const LONE_SURROGATE = /[\ud800-\udfff]/u;
const NAME = /^[0-9A-Za-z_-]+$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

const SCALAR_STYLES: Record<string, number> = {
  [Scalar.PLAIN]: 0,
  [Scalar.QUOTE_DOUBLE]: DoubleQuotedStyle,
  [Scalar.QUOTE_SINGLE]: SingleQuotedStyle,
  [Scalar.BLOCK_LITERAL]: LiteralStyle,
  [Scalar.BLOCK_FOLDED]: FoldedStyle,
};

/** One document of the stream: its node, or the error reading it raises; after the last one, the error the next read raises. */
export interface Composed {
  node: Node | null;
  error: YAMLError | null;
  after: YAMLError | null;
}

/** A defect at an offset of the text. */
interface Defect {
  pos: number;
  message: string;
  /** found by yaml.v3's scanner, which reads one token past a document's end */
  scan?: boolean;
  /** npm `yaml`'s error code */
  code?: string;
}

function text(input: Uint8Array): string {
  let s: string;
  try {
    s = utf8.decode(input);
  } catch {
    throw new YAMLError('yaml: invalid UTF-8');
  }
  const bad = NOT_ALLOWED.exec(s);
  if (bad !== null) throw new YAMLError(`yaml: line ${s.slice(0, bad.index).split(/\r\n?|\n/).length}: control characters are not allowed`);
  // a lone CR breaks a line, as in yaml.v3 (same length: every offset stays)
  return s.replace(/\r(?!\n)/g, '\n');
}

const BLOCK_INDICATORS = new Set(['seq-item-ind', 'explicit-key-ind']);

/**
 * What yaml.v3's scanner refuses and npm `yaml` reads, found on the CST: a
 * tab where a block token may start (after `-` or `?`, or at the head of a
 * line — where the blanks after a plain scalar may still be its own, a tab
 * short of that scalar's indentation), a tab in a block scalar's
 * indentation; `!<>`; in a flow collection, a tag running into `,[]{}`
 * (yaml.v3 reads them as tag characters and so another structure, when
 * not a refusal) and an implicit key over a line break or 1024
 * characters; the directives (one %YAML 1.1, distinct `!…!` %TAG handles,
 * no other name), a `%` at the head of a line being one wherever it is.
 */
function cstDefects(src: string, tokens: readonly CST.Token[]): Defect[] {
  const out: Defect[] = [];
  const fail = (pos: number, message: string) => out.push({ pos, message, scan: true });
  let prev = '';
  // the indentation of the block holding the plain scalar the text last ended with (null: something else came after it)
  let plain: number | null = null;
  const sources = (list: readonly CST.SourceToken[] | undefined, block: boolean) => {
    for (const t of list ?? []) {
      const tab = t.type === 'space' ? t.source.indexOf('\t') : -1;
      if (block && tab >= 0) {
        const lineStart = src.lastIndexOf('\n', t.offset - 1) + 1;
        const head = /^[ \t]*$/.test(src.slice(lineStart, t.offset));
        if (BLOCK_INDICATORS.has(prev) || (head && (plain === null || t.offset + tab - lineStart <= plain))) {
          fail(t.offset, 'found character that cannot start any token');
        }
      }
      if (t.type === 'tag' && t.source === '!<>') fail(t.offset, 'did not find expected tag URI');
      if (!block && t.type === 'tag' && ',[]{}'.includes(src[t.offset + t.source.length] ?? ' ')) fail(t.offset, "did not find expected ',' or ']'");
      if (t.type !== 'space' && t.type !== 'newline') plain = null;
      prev = t.type;
    }
  };
  const blockScalar = (t: CST.BlockScalar) => {
    let indent = -1;
    let at = t.offset + src.slice(t.offset).indexOf(t.source);
    for (const line of t.source.split('\n')) {
      const ws = /^[ \t]*/.exec(line)![0];
      const tab = ws.indexOf('\t');
      if (indent < 0 && ws.length < line.length) indent = tab < 0 ? ws.length : -2;
      if (tab >= 0 && (indent === -2 || tab < indent || indent < 0)) {
        fail(at, 'found a tab character where an indentation space is expected');
        return;
      }
      at += line.length + 1;
    }
  };
  const walk = (t: CST.Token | null | undefined, block: boolean, indent: number): void => {
    if (!t) return;
    switch (t.type) {
      case 'document':
        sources(t.start, true);
        walk(t.value, true, -1);
        sources(t.end, true);
        break;
      case 'block-map':
      case 'block-seq':
      case 'flow-collection': {
        const inBlock = t.type !== 'flow-collection';
        for (const it of t.items) {
          const colon = it.sep?.find((x) => x.type === 'map-value-ind');
          const explicit = it.start.some((x) => x.type === 'explicit-key-ind');
          if (colon && !it.key && !it.start.some((x) => ['explicit-key-ind', 'anchor', 'tag'].includes(x.type))) fail(colon.offset, 'did not find expected key');
          if (!inBlock && it.key && colon && !explicit) {
            if (it.sep!.indexOf(colon) > it.sep!.findIndex((x) => x.type === 'newline') && it.sep!.some((x) => x.type === 'newline')) {
              fail(colon.offset, "did not find expected ',' or '}'");
            } else if (colon.offset - it.key.offset > 1024) fail(colon.offset, "did not find expected ',' or '}'");
          }
          sources(it.start, inBlock);
          walk(it.key, inBlock, inBlock ? t.indent : indent);
          sources(it.sep, inBlock);
          walk(it.value, inBlock, inBlock ? t.indent : indent);
        }
        if (t.type === 'flow-collection') {
          plain = null;
          sources(t.end, block);
        }
        break;
      }
      case 'block-scalar':
        sources(t.props as CST.SourceToken[], block);
        blockScalar(t);
        plain = null;
        break;
      case 'scalar':
        if (t.source.startsWith('%') && (t.offset === 0 || src[t.offset - 1] === '\n')) directive(t.offset, t.source);
        plain = block ? indent : null;
        sources(t.end, block);
        break;
      case 'doc-end':
      case 'alias':
      case 'single-quoted-scalar':
      case 'double-quoted-scalar':
        plain = null;
        sources(t.end, block);
        break;
      default:
        if ('source' in t && t.type !== 'directive') sources([t as unknown as CST.SourceToken], true);
    }
  };
  let version = false;
  let handles = new Set<string>();
  function directive(offset: number, source: string): void {
    const [, name, arg] = /^%(\S*)[ \t]*(\S*)/.exec(source)!;
    if (name === 'YAML') {
      if (version) fail(offset, 'found duplicate %YAML directive');
      else if (arg !== '1.1') fail(offset, 'found incompatible YAML document');
      version = true;
    } else if (name === 'TAG') {
      if (!/^!([0-9A-Za-z_-]*!)?$/.test(arg!)) fail(offset, "did not find expected '!'");
      else if (handles.has(arg!)) fail(offset, 'found duplicate %TAG directive');
      handles.add(arg!);
    } else {
      fail(offset, name === '' ? 'could not find expected directive name' : NAME.test(name!) ? 'found unknown directive name' : 'found unexpected non-alphabetical character');
    }
  }
  for (const t of tokens) {
    if (t.type === 'document') {
      walk(t, true, -1);
      version = false;
      handles = new Set();
      continue;
    }
    if (t.type !== 'directive') {
      walk(t, true, -1);
      continue;
    }
    directive(t.offset, t.source);
  }
  return out;
}

/** Every document of input (the empty stream has none); a refusal of the whole stream throws. */
export function composeAll(input: Uint8Array): Composed[] {
  const src = text(input);
  const lc = new LineCounter();
  let tokens: CST.Token[];
  let docs: Document.Parsed[];
  const composer = new Composer({ schema: 'failsafe', resolveKnownTags: false, uniqueKeys: false });
  try {
    tokens = [...new Parser(lc.addNewLine).parse(src)];
    // a bare `...` after a document holds no document of its own
    docs = [...composer.compose(tokens)].filter((d, i) => i === 0 || d.directives.docStart || !emptyContent(d));
  } catch (e) {
    // npm `yaml` recurses per nesting level: a document deeper than the stack is refused
    if (e instanceof RangeError) throw new YAMLError('yaml: exceeded max depth');
    throw e;
  }
  const defects = cstDefects(src, tokens);
  docs.forEach((doc, i) => {
    for (const e of [...doc.errors, ...doc.warnings.filter((w) => w.code === 'BAD_DIRECTIVE')]) defects.push({ pos: e.pos[0], message: e.message, code: e.code });
    // yaml.v3 starts a stream's first document implicitly, and only with content; a later one at its `---` (a bare
    // `...` after a document ends nothing more)
    if (doc.directives.docStart) return;
    if (!emptyContent(doc)) {
      if (i > 0) defects.push({ pos: doc.range[0], message: 'did not find expected <document start>' });
    } else if (i === 0) defects.push({ pos: doc.range[0], message: 'did not find expected node content' });
  });
  for (const e of composer.streamInfo().errors) defects.push({ pos: e.pos[0], message: e.message });
  defects.sort((a, b) => a.pos - b.pos);
  const failure = (d: Defect | undefined) => (d ? new YAMLError(`yaml: line ${lc.linePos(d.pos).line}: ${d.message.split('\n')[0]}`) : null);
  // a document owns the defects past the previous one's last node up to its own (a token right after a node is past
  // it), and the scanner's up to the next document's first token; the rest are the tail
  const past = (d: Defect, end: number) => d.pos > end || (d.pos === end && d.code === 'UNEXPECTED_TOKEN');
  const out: Composed[] = [];
  let from = -1;
  docs.forEach((doc, i) => {
    const end = doc.contents?.range[1] ?? doc.range[1];
    const next = docs[i + 1]?.contents?.range[0] ?? src.length;
    let error = failure(defects.find((d) => past(d, from) && (!past(d, end) || (d.scan && d.pos <= next))));
    // the document starts at its first directive
    const directive = tokens.find((t) => t.type === 'directive' && t.offset > from && t.offset < doc.range[0]);
    const start = directive?.offset ?? (doc.directives.docStart ? doc.range[0] : nextToken(src, doc.range[0]));
    from = end;
    let node: Node | null = null;
    if (error === null) {
      try {
        node = documentNode(src, doc, start, lc);
      } catch (e) {
        if (!(e instanceof YAMLError)) throw e;
        error = e;
      }
    }
    out.push({ node, error, after: null });
  });
  const tail = failure(defects.find((d) => past(d, from)));
  if (tail !== null) {
    if (out.length === 0) throw tail;
    out[out.length - 1]!.after = tail;
  }
  return out;
}

/** The offset of the next token at or after offset: blanks, line breaks and comments passed over. */
function nextToken(src: string, offset: number): number {
  const blanks = /(?:[ \t\n]|#[^\n]*)*/y;
  blanks.lastIndex = offset;
  blanks.exec(src);
  return blanks.lastIndex;
}

/** A document whose content is nothing at all (no value, no anchor, no tag). */
function emptyContent(doc: Document.Parsed): boolean {
  const c = doc.contents;
  return c === null || (isScalar(c) && c.source === '' && !c.tag && !c.anchor);
}

/** An explicit tag with its %XX escapes decoded, as yaml.v3 reads a tag URI (a sequence's octets checked by their form). */
function tagOf(tag: string, line: number): string {
  if (!tag.includes('%')) return tag;
  return tag.replace(/(?:%[0-9A-Fa-f]{2})+/g, (esc) => {
    const b = Buffer.from(esc.replaceAll('%', ''), 'hex');
    for (let i = 0; i < b.length; ) {
      const w = b[i]! < 0x80 ? 1 : (b[i]! & 0xe0) === 0xc0 ? 2 : (b[i]! & 0xf0) === 0xe0 ? 3 : (b[i]! & 0xf8) === 0xf0 ? 4 : 0;
      if (w === 0) throw new YAMLError(`yaml: line ${line}: found an incorrect leading UTF-8 octet`);
      for (let k = 1; k < w; k++) if (((b[i + k] ?? 0) & 0xc0) !== 0x80) throw new YAMLError(`yaml: line ${line}: found an incorrect trailing UTF-8 octet`);
      i += w;
    }
    return b.toString('utf8');
  });
}

function documentNode(src: string, doc: Document.Parsed, start: number, lc: LineCounter): Node {
  const anchors = new Map<string, Node>();
  /** yaml.v3's mark: a node with an anchor or a tag starts at them; a missing one (no `:` to end at) where the next token starts. */
  const startOf = (offset: number, y: { tag?: string; anchor?: string } | null, empty: boolean): number => {
    if (y?.tag !== undefined || y?.anchor) {
      for (let i = 0; i < 2; i++) {
        let j = offset;
        while (j > 0 && ' \t\n'.includes(src[j - 1]!)) j--;
        let k = j;
        while (k > 0 && !' \t\n'.includes(src[k - 1]!)) k--;
        // the property token: a verbatim tag from its `!<`, else after the last flow indicator of the run
        const run = src.slice(k, j);
        const verbatim = run.endsWith('>') ? run.lastIndexOf('!<') : -1;
        k += verbatim >= 0 ? verbatim : Math.max(run.lastIndexOf('['), run.lastIndexOf('{'), run.lastIndexOf(',')) + 1;
        if (k === j || !'&!'.includes(src[k]!)) break;
        offset = k;
      }
      return offset;
    }
    return empty ? nextToken(src, offset) : offset;
  };
  const make = (kind: number, offset: number, y: { tag?: string; anchor?: string } | null, defaultTag: string, empty = false): Node => {
    const n = zeroNode();
    const at = startOf(offset, y, empty);
    const p = lc.linePos(at);
    n.kind = kind;
    n.line = p.line;
    // a column counts characters, as yaml.v3's does (a JS offset counts UTF-16 units)
    n.column = p.col === 1 ? 1 : [...src.slice(at - p.col + 1, at)].length + 1;
    const fail = (message: string): never => {
      throw new YAMLError(`yaml: line ${n.line}: ${message}`);
    };
    if (y?.tag !== undefined && y.tag !== '!') {
      n.tag = shortTag(tagOf(y.tag, n.line));
      n.style = TaggedStyle;
    } else {
      n.tag = defaultTag;
    }
    if (y?.anchor) {
      if (!NAME.test(y.anchor)) fail('did not find expected alphabetic or numeric character');
      n.anchor = y.anchor;
      anchors.set(y.anchor, n);
    }
    return n;
  };
  const conv = (y: YNode | null, offset: number): Node => {
    if (y === null) return make(ScalarNode, offset, null, resolve('', '')[0], true);
    if (isAlias(y)) {
      const n = make(AliasNode, y.range[0], null, '');
      if (!NAME.test(y.source)) throw new YAMLError(`yaml: line ${n.line}: did not find expected alphabetic or numeric character`);
      n.value = y.source;
      n.alias = anchors.get(y.source) ?? null;
      if (n.alias === null) throw new YAMLError(`yaml: unknown anchor '${y.source}' referenced`);
      return n;
    }
    if (isScalar(y)) {
      const value = y.source ?? String(y.value ?? '');
      const style = SCALAR_STYLES[y.type ?? Scalar.PLAIN] ?? 0;
      const n = make(ScalarNode, y.range[0], y, style !== 0 ? strTag : value === '<<' ? mergeTag : resolve('', value)[0]);
      if (style === DoubleQuotedStyle && LONE_SURROGATE.test(value)) {
        throw new YAMLError(`yaml: line ${n.line}: found invalid Unicode character escape code`);
      }
      n.value = value;
      n.style |= style;
      return n;
    }
    if (isMap(y)) {
      // a block mapping starts where its first key does, the key's anchor or tag included
      const k0 = y.items[0]?.key as YNode | null | undefined;
      const first = !y.flow && (isScalar(k0) || isAlias(k0)) ? startOf(k0.range[0], k0 as { tag?: string; anchor?: string }, false) : y.range[0];
      const n = make(MappingNode, Math.min(y.range[0], first), y, mapTag);
      if (y.flow) n.style |= FlowStyle;
      for (const pair of y.items) {
        const k = pair.key as YNode | null;
        const v = pair.value as YNode | null;
        n.content.push(conv(k, k?.range[0] ?? y.range[0]));
        n.content.push(conv(v, v?.range[0] ?? k?.range[1] ?? y.range[0]));
      }
      return n;
    }
    if (isSeq(y)) {
      const n = make(SequenceNode, y.range[0], y, seqTag);
      if (y.flow) n.style |= FlowStyle;
      for (const item of y.items as (YNode | null)[]) n.content.push(conv(item, item?.range[0] ?? y.range[0]));
      return n;
    }
    throw new YAMLError('yaml: unknown node');
  };
  const d = make(DocumentNode, start, null, '');
  // an empty document's null sits where the next token starts, as a missing value does
  d.content.push(emptyContent(doc) ? conv(null, doc.contents?.range[0] ?? doc.range[1]) : conv(doc.contents as YNode | null, doc.contents!.range[0]));
  return d;
}
