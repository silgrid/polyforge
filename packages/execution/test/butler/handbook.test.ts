import assert from 'node:assert/strict';
import { test } from 'node:test';
import { butlerPf, projectHandbookType, ticketHandbookType } from '../../src/index.ts';

test('each butler role reads and writes only its own project handbook memory', async () => {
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

  assert.equal(await handbook.read(pair, 'project'), undefined);
  assert.equal(await handbook.read(pair, 'ticket'), undefined);
  await handbook.write(pair, '项目管家的规矩', 'project');
  await handbook.write(pair, '票管家的规矩', 'ticket');
  assert.deepEqual([...saved.values()].map(row => [row.type, row.title]), [
    [projectHandbookType, 'polyforge 项目手册（项目管家）'],
    [ticketHandbookType, 'polyforge 项目手册（票管家）'],
  ]);
  assert.equal((await handbook.read(pair, 'project'))?.text, '项目管家的规矩');
  assert.equal((await handbook.read(pair, 'ticket'))?.text, '票管家的规矩');
});
