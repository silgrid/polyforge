import { strict as assert } from 'node:assert';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const script = readFileSync(new URL('../src/dev-channel.js', import.meta.url), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
function page(hash, serve) {
  const nodes = [{ hidden: false }, { hidden: false }], fallback = { checked: false };
  const requests = [];
  let onChange;
  const location = { hash };
  runInNewContext(script, {
    location, crypto: webcrypto, TextEncoder, decodeURIComponent, Uint8Array, Number,
    document: { querySelectorAll: () => nodes, getElementById: id => id === 'ch-rc' ? fallback : null },
    addEventListener: (_, cb) => { onChange = cb; },
    fetch: async (url, opts) => { requests.push({ url, opts }); return serve(); },
  });
  return { nodes, fallback, requests, change: next => { location.hash = next; onChange(); } };
}
const response = body => ({ ok: true, headers: { get: name => name === 'content-type' ? 'text/plain; charset=utf-8' : null }, text: async () => body });

test('dev is hidden until a valid UTF-8 digest matches a fresh same-origin list', async () => {
  const key = 'fixture-only-中文';
  let list = `${digest(key)}\n`;
  const p = page(`#key=${encodeURIComponent(key)}`, () => response(list));
  assert.deepEqual(p.nodes.map(n => n.hidden), [true, true]);
  await tick();
  assert.deepEqual(p.nodes.map(n => n.hidden), [false, false]);
  assert.deepEqual(p.requests.map(r => [r.url, r.opts.cache]), [['/dev-channel-hashes', 'no-store']]);
  list = 'invalid';
  p.change(`#key=${encodeURIComponent(key)}`);
  await tick();
  assert.deepEqual(p.nodes.map(n => n.hidden), [true, true]);
  list = `${digest(key)}\n`;
  p.change('#key=wrong');
  await tick();
  assert.deepEqual(p.nodes.map(n => n.hidden), [true, true]);
  p.change('#nothing');
  assert.equal(p.fallback.checked, true);
  assert.deepEqual(p.nodes.map(n => n.hidden), [true, true]);
});

test('missing/bad list, failed fetch, malformed fragment and stale request fail closed', async () => {
  for (const serve of [() => { throw Error('offline'); }, () => response(''), () => response('A'.repeat(64) + '\n'),
    () => ({ ...response(digest('x') + '\n'), ok: false })]) {
    const p = page('#key=x', serve);
    await tick();
    assert.ok(p.nodes.every(n => n.hidden));
  }
  const p = page('#key=%zz', () => response(digest('x') + '\n'));
  await tick();
  assert.equal(p.requests.length, 0);
  let finish;
  const slow = page('#key=x', () => new Promise(resolve => { finish = resolve; }));
  await tick();
  slow.change('#key=other');
  finish(response(digest('x') + '\n'));
  await tick();
  assert.ok(slow.nodes.every(n => n.hidden));
});
