import assert from 'node:assert/strict';
import { test } from 'node:test';
import { butlerPf, ticketHandbookType } from '../../src/index.ts';

test('the ticket butler reads and writes its own project handbook memory, not the retired project one', async () => {
  const saved = new Map<string, { id: string; project: string; type: string; title: string; content: string; updated_at: string }>();
  let next = 0;
  const hub = {
    async searchMemories(query: { project: string; type: string }) {
      const items = [...saved.values()].filter(row => row.project === query.project && row.type === query.type)
        .map(({ id, updated_at }) => ({ id, updated_at }));
      return Buffer.from(JSON.stringify({ items }));
    },
    async createMemory(body: { project: string; type: string; title?: string; content: string }) {
      const id = `mem_${++next}`;
      saved.set(id, { id, project: body.project, type: body.type, title: body.title ?? '', content: body.content, updated_at: '2026-12-22T00:00:00Z' });
      return Buffer.from(JSON.stringify({ id }));
    },
    async getMemory(id: string) {
      const row = saved.get(id);
      return row ? Buffer.from(JSON.stringify(row)) : Buffer.from('{}');
    },
    async getMemoryContent(id: string) {
      return Buffer.from(saved.get(id)?.content ?? '');
    },
  };
  const ctx = { identity: { task: '' }, hub };
  const pf = { hub: async <R>(_op: string, _at: unknown, body: (value: unknown) => Promise<R>) => await body(ctx) };
  const { handbook } = butlerPf(pf as never);
  const pair = { profile: 'default', project: 'polyforge', workspace: '/tmp/work' } as never;

  await hub.createMemory({ project: 'polyforge', type: 'rule.butler', content: '旧手册' });
  assert.equal(await handbook.read(pair), undefined);
  await handbook.write(pair, '票管家的规矩');
  assert.deepEqual([...saved.values()].slice(1).map(row => [row.type, row.title]), [[ticketHandbookType, 'polyforge 项目手册（票管家）']]);
  assert.equal((await handbook.read(pair))?.text, '票管家的规矩');
});
