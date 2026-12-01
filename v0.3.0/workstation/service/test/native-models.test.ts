// carries: v0.3.0/workstation/service/native-models.ts v0.3.0/workstation/service/store.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { message } from '../../../client/src/shared/wire.ts';
import { fillModels, withNativeModels } from '../native-models.ts';
import { SessionStore } from '../store.ts';
import type { Harness } from '../store.ts';

const lines = (rows: object[]) => rows.map(row => `${JSON.stringify(row)}\n`).join('');

/** A session whose projection was recorded before replies kept their model, as an older workstation wrote it. */
async function olderSession(t: TestContext, harness: Harness) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-native-models-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  await mkdir(workspace);
  const store = new SessionStore(join(root, 'state'));
  const { id } = store.create(harness, workspace);
  for (const [role, text] of [['user', '先读配置'], ['assistant', '读到了，用 glm 回答。'], ['user', '换个模型再说'], ['assistant', '换成 Sonnet 了。\n第二段'],
    ['assistant', '没有原生记录的回复']]) {
    store.append(id, { role, content: [{ type: 'text', text }] });
  }
  const source = { id, harness, runtimeDir: () => store.runtimeDir(id), claudeConfig: join(root, 'claude') };
  const page = async () => (await withNativeModels(source, store.history(id, 50).messages)).map(row => message(row)).map(row => row && [row.text, row.model, row.provider]);
  return { root, id, store, source, page };
}

test('replies recorded before the projection kept their model take it from the Pi session file, per reply', async t => {
  const { store, id, page } = await olderSession(t, 'pi');
  const assistant = (text: string, model: string, provider: string) =>
    ({ type: 'message', id: text, message: { role: 'assistant', content: [{ type: 'thinking', thinking: '…' }, { type: 'text', text }], model, provider } });
  await writeFile(join(store.runtimeDir(id), 'session.jsonl'), lines([
    { type: 'session', version: 3, id },
    { type: 'message', message: { role: 'user', content: '先读配置' } },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'read' }], model: 'glm-5.3', provider: 'zai' } },
    assistant('读到了，用 glm 回答。', 'glm-5.3', 'zai'),
    assistant('换成 Sonnet 了。\n第二段', 'claude-sonnet-4-5', 'anthropic'),
  ]));
  assert.deepEqual(await page(), [
    ['先读配置', undefined, undefined],
    ['读到了，用 glm 回答。', 'glm-5.3', 'zai'],
    ['换个模型再说', undefined, undefined],
    ['换成 Sonnet 了。\n第二段', 'claude-sonnet-4-5', 'anthropic'],
    ['没有原生记录的回复', undefined, undefined],
  ]);
});

test('Claude replies take message.model from ~/.claude/projects, one text block or several', async t => {
  const { root, id, page } = await olderSession(t, 'claude');
  const project = join(root, 'claude', 'projects', '-work');
  await mkdir(project, { recursive: true });
  const reply = (model: string, text: string) => ({ type: 'assistant', message: { role: 'assistant', model, content: [{ type: 'text', text }] } });
  await writeFile(join(project, `${id}.jsonl`), lines([
    { type: 'user', message: { role: 'user', content: '先读配置' } },
    reply('claude-haiku-4-5', '读到了，用 glm 回答。'),
    { type: 'assistant', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } },
    reply('claude-sonnet-4-5-20250929', '换成 Sonnet 了。'),
    reply('claude-sonnet-4-5-20250929', '第二段'),
  ]));
  assert.deepEqual((await page()).filter(row => row?.[1]).map(row => row![1]), ['claude-haiku-4-5', 'claude-sonnet-4-5-20250929']);
});

test('without a transcript, or with every model known, the page is left as it is', async t => {
  const { page } = await olderSession(t, 'pi');
  assert.ok((await page()).every(row => row?.[1] === undefined));
  const rows = [{ role: 'assistant', content: [{ type: 'text', text: 'a' }], model: 'known' }];
  assert.equal(await withNativeModels({ id: 'x', harness: 'pi', runtimeDir: () => { throw new Error('not read'); }, claudeConfig: '/nowhere' }, rows), rows);
  // A row that already has its model keeps it, and still moves the match on.
  assert.deepEqual(fillModels([
    { role: 'assistant', content: [{ type: 'text', text: 'one' }], model: 'own' },
    { role: 'assistant', content: [{ type: 'text', text: 'one' }] },
  ], [{ text: 'one', model: 'first' }, { text: 'one', model: 'second' }]).map(row => row.model), ['own', 'second']);
});
