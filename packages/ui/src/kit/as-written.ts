// A chat's text as Markdown. Its writer may not have meant Markdown at all, so nothing they wrote goes missing or changes.
import type { FootnoteDefinition, Nodes, Paragraph, Parent, PhrasingContent, Root, RootContent } from 'mdast';

const lines = (text: string): PhrasingContent[] => text.split(/\r?\n/)
  .flatMap((value, n): PhrasingContent[] => n ? [{ type: 'break' }, { type: 'text', value }] : [{ type: 'text', value }]);
const paragraph = (text: string): Paragraph => ({ type: 'paragraph', children: lines(text) });

/**
 * A remark plugin: every line break in the text is one on the page, a list's items keep the numbers they were given, and
 * what Markdown would not show is text: pasted HTML, a link's definition (`[注意]: 明天`), a footnote nobody refers to.
 */
export function remarkAsWritten() {
  return (tree: Root, file: { toString(): string }) => {
    const text = file.toString();
    const source = (node: Nodes) => text.slice(node.position!.start.offset, node.position!.end.offset);
    const referred = new Set<string>();
    footnotes(tree, referred);
    visit(tree, source, ({ identifier }) => referred.delete(identifier));
  };
}

/** Collects the footnotes the text refers to. */
function footnotes(node: Nodes, referred: Set<string>): void {
  if (node.type === 'footnoteReference') referred.add(node.identifier);
  if ('children' in node) for (const child of node.children) footnotes(child, referred);
}

/** `shown`: whether the page shows this footnote, as it does the first of a name that is referred to. */
function visit(node: Parent, source: (node: Nodes) => string, shown: (note: FootnoteDefinition) => boolean): void {
  const inText = node.type === 'paragraph' || node.type === 'heading';
  node.children = node.children.flatMap((child): RootContent[] => {
    if (child.type === 'text') return lines(child.value);
    if (child.type === 'html' && child.value.includes('\n')) return inText ? lines(child.value) : [paragraph(child.value)];
    // The definition stays too, for the links that use it.
    if (child.type === 'definition') return [paragraph(source(child)), child];
    if (child.type === 'footnoteDefinition' && !shown(child)) return [paragraph(source(child))];
    if (child.type === 'list' && child.ordered) {
      const numbers = child.children.map(item => /^\d+/.exec(source(item))?.[0]);
      // A list written `1.` `1.` `1.` leaves the counting to Markdown.
      if (new Set(numbers).size > 1) child.children.forEach((item, n) => { item.data = { hProperties: { value: numbers[n] } }; });
    }
    if ('children' in child) visit(child, source, shown);
    return [child];
  }) as typeof node.children;
}
