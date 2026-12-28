import type { FootnoteDefinition, Nodes, Paragraph, Parent, PhrasingContent, Root, RootContent } from 'mdast';

const lines = (text: string): PhrasingContent[] => text.split(/\r?\n/)
  .flatMap((value, n): PhrasingContent[] => n ? [{ type: 'break' }, { type: 'text', value }] : [{ type: 'text', value }]);
const paragraph = (text: string): Paragraph => ({ type: 'paragraph', children: lines(text) });

export function remarkAsWritten() {
  return (tree: Root, file: { toString(): string }) => {
    const text = file.toString();
    const source = (node: Nodes) => text.slice(node.position!.start.offset, node.position!.end.offset);
    const referred = new Set<string>();
    footnotes(tree, referred);
    visit(tree, source, ({ identifier }) => referred.delete(identifier));
  };
}

function footnotes(node: Nodes, referred: Set<string>): void {
  if (node.type === 'footnoteReference') referred.add(node.identifier);
  if ('children' in node) for (const child of node.children) footnotes(child, referred);
}

function visit(node: Parent, source: (node: Nodes) => string, shown: (note: FootnoteDefinition) => boolean): void {
  const inText = node.type === 'paragraph' || node.type === 'heading';
  node.children = node.children.flatMap((child): RootContent[] => {
    if (child.type === 'text') return lines(child.value);
    if (child.type === 'html' && child.value.includes('\n')) return inText ? lines(child.value) : [paragraph(child.value)];
    if (child.type === 'definition') return [paragraph(source(child)), child];
    if (child.type === 'footnoteDefinition' && !shown(child)) return [paragraph(source(child))];
    if (child.type === 'list' && child.ordered) {
      const numbers = child.children.map(item => /^\d+/.exec(source(item))?.[0]);
      if (new Set(numbers).size > 1) child.children.forEach((item, n) => { item.data = { hProperties: { value: numbers[n] } }; });
    }
    if ('children' in child) visit(child, source, shown);
    return [child];
  }) as typeof node.children;
}
