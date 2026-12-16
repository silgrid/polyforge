import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ACTION_SLOW_MS, createAction } from '../src/kit/action.ts';

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('createAction is immediately busy, single-flight, slow after 300ms and keeps failures until reset', async () => {
  const store = createAction();
  let seen: boolean | undefined;
  const stop = store.subscribe(() => { seen = store.getSnapshot().busy; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const first = store.run(async () => { calls++; await gate; return 'done'; }, { key: 'save', slow: '正在保存…' });
  assert.equal(seen, true);
  assert.deepEqual(store.getSnapshot(), { busy: true, active: 'save', slow: '', error: '', failed: '' });
  assert.equal(await store.run(async () => { calls++; }, 'ignored'), undefined);
  assert.equal(calls, 1);
  await pause(ACTION_SLOW_MS - 100);
  assert.equal(store.getSnapshot().slow, '');
  await pause(130);
  assert.equal(store.getSnapshot().slow, '正在保存…');
  release();
  assert.equal(await first, 'done');
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '', failed: '' });
  stop();

  await store.run(async () => { throw new Error('连不上主机'); }, { key: 'connect', slow: '正在连接…' });
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '连不上主机', failed: 'connect' });
  await store.run(async () => { throw new Error('字段错误'); }, { key: 'field', handled: true });
  assert.equal(store.getSnapshot().error, '');
  assert.equal(store.getSnapshot().failed, '');
  await store.run(async () => 'fast', { key: 'fast', slow: '不应出现' });
  assert.deepEqual(store.getSnapshot(), { busy: false, active: '', slow: '', error: '', failed: '' });
  await store.run(async () => { throw new Error('再失败'); });
  store.clearError();
  assert.equal(store.getSnapshot().error, '');
  store.dispose();
});

test('button CSS has 100ms press states for every kind, reduced motion and the spinner; launcher colour tokens match renderer', () => {
  const surfaces = readFileSync(new URL('../src/kit/desktop-surfaces.css', import.meta.url), 'utf8');
  assert.match(surfaces, /transition:[^;]*100ms/);
  assert.match(surfaces, /\.desktop-button:not\(:disabled, \[aria-disabled='true'\]\):active \{ transform: translateY\(1px\); \}/);
  for (const kind of ['primary', 'danger', 'plain', 'icon'])
    assert.match(surfaces, new RegExp(`data-kind='${kind}'[^\\n]*:active`));
  assert.match(surfaces, /var\(--hover\) 84%, var\(--text\) 16%/);
  assert.match(surfaces, /var\(--blue-hover\) 82%, black 18%/);
  assert.match(surfaces, /var\(--red\) 82%, black 18%/);
  assert.match(surfaces, /@media \(prefers-reduced-motion: reduce\) \{\n  \.desktop-button \{ transition: none; \}/);
  assert.match(surfaces, /\.desktop-button-spinner/);
  const launcher = readFileSync(new URL('../../../apps/desktop/src/launcher/style.css', import.meta.url), 'utf8');
  for (const token of ['--green: #16644b;', '--green-bg: #e6f6ee;', '--amber-bg: #fff0d6;',
    '--green: #86d9b5;', '--green-bg: #203c34;', '--amber-bg: #45351d;'])
    assert.ok(launcher.includes(token), token);
});
