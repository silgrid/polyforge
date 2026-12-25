// A chat's line breaks: people end a line to end it, where Markdown runs a paragraph's lines together.
import type { Parent, PhrasingContent, Root, RootContent } from 'mdast';

const lines = (text: string): PhrasingContent[] => text.split(/\r?\n/)
  .flatMap((value, n): PhrasingContent[] => n ? [{ type: 'break' }, { type: 'text', value }] : [{ type: 'text', value }]);

/** A remark plugin: every line break in the text is one on the page; what is pasted as HTML keeps its lines as text. */
export function remarkLineBreaks() {
  return (tree: Root) => visit(tree);
}

function visit(node: Parent): void {
  const inText = node.type === 'paragraph' || node.type === 'heading';
  node.children = node.children.flatMap((child): RootContent[] => {
    if (child.type === 'text') return lines(child.value);
    if (child.type === 'html' && child.value.includes('\n')) {
      return inText ? lines(child.value) : [{ type: 'paragraph', children: lines(child.value) }];
    }
    if ('children' in child) visit(child);
    return [child];
  }) as typeof node.children;
}
