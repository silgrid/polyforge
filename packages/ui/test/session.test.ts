import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RowView, type RowRenderers } from '@polyforge/ui/session';

test('shared row renderers dispatch message, tool and notice rows', () => {
  const render: RowRenderers = {
    message: message => message.text,
    tool: tool => `${tool.name}:${tool.status}`,
    notice: notice => notice.text,
  };
  const items = [
    { kind: 'message' as const, message: { entryId: 'a', role: 'user' as const, text: '<read>' } },
    { kind: 'tool' as const, tool: { entryId: 'b', name: 'Read', key: 'call', status: 'success' as const } },
    { kind: 'notice' as const, notice: { entryId: 'c', source: 'subagent' as const, text: 'finished' } },
  ];
  const html = items.map(row => renderToStaticMarkup(createElement(RowView, { row, render }))).join('');
  assert.equal(html, '&lt;read&gt;Read:successfinished');
});
