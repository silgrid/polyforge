import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RecordView, type RowRenderers } from '../src/session/index.ts';

test('chat and step records use the same message, tool and notice renderers in cursor order', () => {
  const render: RowRenderers = {
    message: message => message.text,
    tool: tool => `${tool.name}:${tool.status}`,
    notice: notice => notice.text,
  };
  const html = renderToStaticMarkup(createElement(RecordView, { render, page: { hasMore: false, rows: [
    { kind: 'message', message: { entryId: 'a', role: 'user', text: '<read>' } },
    { kind: 'tool', tool: { entryId: 'b', name: 'Read', key: 'call', status: 'success' } },
    { kind: 'notice', notice: { entryId: 'c', source: 'subagent', text: 'finished' } },
  ] } }));
  assert.equal(html, '&lt;read&gt;Read:successfinished');
});
