import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCAL_SECRET_FILE, localSecret } from '../src/main/local-auth.ts';
import { localHostKey, ownedLocalSender, storedHostKey } from '../src/main/local-host-key.ts';
import { LOCAL_HOST_KEY_CLEAR_SECONDS, LOCAL_ORIGIN } from '../src/shared/local-workstation-bridge.ts';

// 本机's host key, answered only to the owned local page (local-ipc.ts): the same sender rule as its other requests.
const secret = 'k'.repeat(43);
const refusal = '此页面无权查看本机的主机密钥。';
// Electron 45's clipboard answers asynchronously; the timer's clearing settles on the next turns.
const settled = () => new Promise(resolve => setImmediate(resolve));

function world() {
  const mainFrame = { url: `${LOCAL_ORIGIN}/app/` };
  const contents = { mainFrame, destroyed: false, isDestroyed() { return this.destroyed; } };
  const window = { destroyed: false, isDestroyed() { return this.destroyed; } };
  const state = { shown: true as boolean, running: true as boolean, reads: 0, clipboard: '' };
  const clipboard = {
    readText: async () => state.clipboard,
    writeText: async (text: string) => { state.clipboard = text; },
    clear: () => { state.clipboard = ''; },
  };
  const key = localHostKey({
    allowed: event => ownedLocalSender(event, state.shown ? { contents, window } : undefined, state.running, refusal),
    secret: async () => { state.reads++; return secret; },
    clipboard,
  });
  const fromPage = { sender: contents, senderFrame: mainFrame };
  return { key, state, contents, window, mainFrame, fromPage };
}

test('the owned local page, shown and on its entry URL, gets the key; nothing is read before the sender is checked', async () => {
  const { key, state, mainFrame, fromPage } = world();
  assert.equal(await key.reveal(fromPage), secret);
  // Deep links in the query or fragment stay the local entry.
  mainFrame.url = `${LOCAL_ORIGIN}/app/?session=a#b`;
  assert.equal(await key.reveal(fromPage), secret);
  assert.equal(state.reads, 2);
});

test('every other sender is refused before the key is read: remote host pages, subframes, other URLs, a hidden or stopped host', async () => {
  const cases: [string, (w: ReturnType<typeof world>) => unknown][] = [
    ['a remote host page', w => ({ sender: { mainFrame: { url: 'https://office.example.com/app/' } }, senderFrame: { url: 'https://office.example.com/app/' } })],
    ['a remote page that pretends the local URL', w => ({ sender: {}, senderFrame: { url: `${LOCAL_ORIGIN}/app/` } })],
    ['a subframe of the local page', w => ({ sender: w.contents, senderFrame: { url: `${LOCAL_ORIGIN}/app/` } })],
    ['the local page off its entry URL', w => { w.mainFrame.url = `${LOCAL_ORIGIN}/api/web-auth`; return w.fromPage; }],
    ['the local page navigated to another origin', w => { w.mainFrame.url = 'https://evil.example.com/app/'; return w.fromPage; }],
    ['no sender frame', w => ({ sender: w.contents, senderFrame: null })],
    ['the local page while another host is shown', w => { w.state.shown = false; return w.fromPage; }],
    ['the local page while 本机 is not running', w => { w.state.running = false; return w.fromPage; }],
    ['a destroyed page', w => { w.contents.destroyed = true; return w.fromPage; }],
    ['a closed window', w => { w.window.destroyed = true; return w.fromPage; }],
  ];
  for (const [name, sender] of cases) {
    const w = world();
    const event = sender(w) as Parameters<typeof w.key.reveal>[0];
    await assert.rejects(w.key.reveal(event), { message: refusal }, name);
    await assert.rejects(w.key.copy(event), { message: refusal }, name);
    assert.equal(w.state.reads, 0, name);
    assert.equal(w.state.clipboard, '', name);
  }
});

test('copy puts the key on the clipboard, answers without it, and clears it after 60 s only while it still holds the key', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { key, state, fromPage } = world();
  const answer = await key.copy(fromPage);
  assert.equal(state.clipboard, secret);
  assert.ok(!JSON.stringify(answer ?? null).includes(secret));
  assert.deepEqual(answer, { clearAfterSeconds: LOCAL_HOST_KEY_CLEAR_SECONDS });
  assert.equal(LOCAL_HOST_KEY_CLEAR_SECONDS, 60);
  t.mock.timers.tick(59_999);
  await settled();
  assert.equal(state.clipboard, secret);
  t.mock.timers.tick(1);
  await settled();
  assert.equal(state.clipboard, '');

  // Something else copied meanwhile stays.
  await key.copy(fromPage);
  state.clipboard = 'the user copied this';
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(state.clipboard, 'the user copied this');

  // A second copy starts the 60 s again.
  await key.copy(fromPage);
  t.mock.timers.tick(30_000);
  await settled();
  await key.copy(fromPage);
  t.mock.timers.tick(59_000);
  await settled();
  assert.equal(state.clipboard, secret);
  t.mock.timers.tick(1_000);
  await settled();
  assert.equal(state.clipboard, '');
});

test('clearClipboard (the app quits) clears the key at once, only if the clipboard still holds it, and cancels the timer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { key, state, fromPage } = world();
  await key.copy(fromPage);
  await key.clearClipboard();
  assert.equal(state.clipboard, '');
  state.clipboard = 'later text';
  t.mock.timers.tick(60_000);
  await settled();
  assert.equal(state.clipboard, 'later text');

  await key.copy(fromPage);
  state.clipboard = 'other';
  await key.clearClipboard();
  assert.equal(state.clipboard, 'other');
});

test('the key is the one localSecret reads from userData (the running host\'s password), read only: a missing file says so', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'local-host-key-'));
  const { contents, mainFrame } = world();
  const key = localHostKey({
    allowed: event => ownedLocalSender(event, { contents, window: { isDestroyed: () => false } }, true, refusal),
    secret: () => storedHostKey(dir),
    clipboard: { readText: () => '', writeText() {}, clear() {} },
  });
  const fromPage = { sender: contents, senderFrame: mainFrame };
  // No file (removed while the host runs, say): nothing is created — a new key would not be the running host's password.
  await assert.rejects(key.reveal(fromPage), { message: '密钥文件缺失，重启本机后再试' });
  await assert.rejects(key.copy(fromPage), { message: '密钥文件缺失，重启本机后再试' });
  assert.equal(existsSync(join(dir, LOCAL_SECRET_FILE)), false);
  await writeFile(join(dir, LOCAL_SECRET_FILE), Buffer.concat([Buffer.from([0]), Buffer.from(secret)]), { mode: 0o600 });
  assert.equal(await key.reveal(fromPage), secret);
  assert.equal(await localSecret(dir), secret);
});
