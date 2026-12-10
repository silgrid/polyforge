import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appSavesFiles, clipboardReadable, readClipboardText, saveFile } from '../src/renderer/save-file.ts';
import type { AppFileResult, AppFileSource } from '../src/shared/client-app-bridge.ts';

/** A container with just what saveFile's <a download> uses: the link it appends, clicks and removes. */
function fakeContainer() {
  const events: string[] = [];
  const links: { href: string; download: string; hidden: boolean }[] = [];
  const container = {
    ownerDocument: {
      createElement(tag: string) {
        assert.equal(tag, 'a');
        const link = { href: '', download: '', hidden: false, click() { events.push(`click ${link.download} ${link.href}`); }, remove() { events.push('remove'); } };
        links.push(link);
        return link;
      },
    },
    append() { events.push('append'); },
  };
  return { container: container as unknown as Element, events, links };
}

test('without the app\'s saveFile a host route goes to the browser through an <a download>, as before', async () => {
  const { container, events, links } = fakeContainer();
  const outcome = await saveFile({ url: '/api/sessions/s/file-download?path=a.txt' }, 'a.txt', '', { container, bridge: {} });
  assert.deepEqual(outcome, { ok: true, via: 'browser' });
  assert.deepEqual(events, ['append', 'click a.txt /api/sessions/s/file-download?path=a.txt', 'remove']);
  assert.equal(links[0].hidden, true);
});

test('without the app\'s saveFile bytes go to the browser through a blob URL that lives a minute', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const created: Blob[] = [];
  const revoked: string[] = [];
  t.mock.method(URL, 'createObjectURL', (blob: Blob) => { created.push(blob); return 'blob:fixture/1'; });
  t.mock.method(URL, 'revokeObjectURL', (url: string) => { revoked.push(url); });
  const { container, events } = fakeContainer();
  const bytes = new Blob(['<svg/>'], { type: 'image/svg+xml' });
  // An older phone app (no saveFile) is the same as a browser.
  const outcome = await saveFile({ bytes }, 'image.svg', 'image/svg+xml', { container, bridge: { readClipboard: async () => null } });
  assert.deepEqual(outcome, { ok: true, via: 'browser' });
  assert.deepEqual(created, [bytes]);
  assert.deepEqual(events, ['append', 'click image.svg blob:fixture/1', 'remove']);
  t.mock.timers.tick(59_999);
  assert.deepEqual(revoked, []);
  t.mock.timers.tick(1);
  assert.deepEqual(revoked, ['blob:fixture/1']);
});

test('with the app\'s saveFile the app gets the source, name and type, and no link is made', async () => {
  const calls: [AppFileSource, string, string][] = [];
  let answer: AppFileResult = { ok: true };
  const bridge = { saveFile: async (source: AppFileSource, name: string, mime: string) => { calls.push([source, name, mime]); return answer; } };
  const { container, events } = fakeContainer();
  const bytes = new Blob(['x']);
  assert.deepEqual(await saveFile({ url: '/api/sessions/x/file-download?path=a.tar.gz' }, 'a.tar.gz', 'application/gzip', { container, bridge }), { ok: true, via: 'app' });
  assert.deepEqual(await saveFile({ bytes }, 'p.png', 'image/png', { container, bridge }), { ok: true, via: 'app' });
  assert.deepEqual(calls, [[{ url: '/api/sessions/x/file-download?path=a.tar.gz' }, 'a.tar.gz', 'application/gzip'], [{ bytes }, 'p.png', 'image/png']]);
  assert.deepEqual(events, []);
  // The app's failure comes back as it said it, its status included; a closed share sheet is 'cancelled'.
  answer = { ok: false, code: 'failed', message: '主机拒绝了下载（HTTP 404）。', status: 404 };
  assert.deepEqual(await saveFile({ url: '/api/x' }, 'x', '', { container, bridge }), answer);
  answer = { ok: false, code: 'cancelled', message: '已取消。' };
  assert.deepEqual(await saveFile({ bytes }, 'x', '', { container, bridge }), answer);
});

test('the app saves files itself only where its bridge has saveFile (an image\'s 「保存」 shows there)', { timeout: 5_000 }, () => {
  assert.equal(appSavesFiles({ saveFile: async () => ({ ok: true }) }), true);
  assert.equal(appSavesFiles({}), false);
});

test('粘贴 reads through the app\'s readClipboard where it has one, else the browser\'s clipboard', async () => {
  const browser = { clipboard: { readText: async () => 'from the browser' } } as unknown as Navigator;
  const none = {} as Navigator;
  assert.equal(await readClipboardText({ readClipboard: async () => ({ text: 'from the app', truncated: false }) }, browser), 'from the app');
  // Nothing readable in the app is an empty paste, never the browser's refusal.
  assert.equal(await readClipboardText({ readClipboard: async () => null }, none), '');
  assert.equal(await readClipboardText({}, browser), 'from the browser');
  await assert.rejects(readClipboardText({}, { clipboard: { readText: async () => { throw new DOMException('denied', 'NotAllowedError'); } } } as unknown as Navigator));
  assert.equal(clipboardReadable({ readClipboard: async () => null }, none), true);
  assert.equal(clipboardReadable({}, browser), true);
  assert.equal(clipboardReadable({}, none), false);
});
