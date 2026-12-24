// carries: apps/desktop/src/main/preview-windows.ts
// The Mac app's windows for the preview addresses a host page opens (main/preview-windows.ts): one for each host and
// address, at the front and loaded anew when it is opened again; and links off the host, one a second to the browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPreviewWindows, oncePerSecond } from '../src/main/preview-windows.ts';

const T = { timeout: 10_000 };
const origin = 'http://127.0.0.1:30143';
const preview = 'http://127.0.0.1:30144';

/** A stand-in for a preview window: what was asked of it, and its page's address (none until it commits one). */
function fakeWindow() {
  const calls: string[] = [];
  let closed = () => {};
  return {
    calls, at: '', close: () => closed(),
    once: (_event: 'closed', listener: () => void) => { closed = listener; },
    show: () => { calls.push('show'); },
    focus: () => { calls.push('focus'); },
    async loadURL(address: string) { calls.push(`load ${address}`); },
    webContents: { getURL(): string { return window.at; }, reload: () => { calls.push('reload'); } },
  };
}
let window: ReturnType<typeof fakeWindow>;

test('an address opened again brings its window forward, loaded anew; another address, or another host, gets its own', T, () => {
  const windows = createPreviewWindows();
  let created = 0;
  const open = (host: string, address: string) => windows.open(host, address, () => {
    created += 1;
    return window = fakeWindow();
  });
  open(origin, `${preview}/files/acme/report/#a`);
  const first = window;
  first.at = `${preview}/files/acme/report/#a`;
  assert.deepEqual([created, first.calls], [1, []]);
  open(origin, `${preview}/files/acme/report/#a`);
  assert.deepEqual([created, first.calls], [1, ['reload', 'show', 'focus']]);
  // Through the host's own origin, which sends it on: the same page.
  open(origin, `${origin}/files/acme/report/#a`);
  assert.deepEqual([created, first.calls.length], [1, 6]);
  // The user went elsewhere in it: the address asked for comes back.
  first.at = `${preview}/files/acme/report/b.html`;
  open(origin, `${preview}/files/acme/report/#a`);
  assert.deepEqual(first.calls.slice(6), [`load ${preview}/files/acme/report/#a`, 'show', 'focus']);
  for (const [host, address] of [[origin, `${preview}/files/acme/report/`], [origin, `${preview}/files/acme/report/?x=1#a`],
    [origin, `${preview}/preview/5173/`], ['https://office.example.com', 'https://office.example.com:8443/files/acme/report/#a']]) {
    const before = created;
    open(host, address);
    assert.equal(created, before + 1, `${host} ${address}`);
  }
});

test('a closed window is forgotten: its address opens a new one', T, () => {
  const windows = createPreviewWindows();
  let created = 0;
  const open = () => windows.open(origin, `${preview}/files/acme/report/`, () => {
    created += 1;
    return window = fakeWindow();
  });
  open();
  window.close();
  open();
  assert.deepEqual([created, window.calls], [2, []]);
});

test('links off the host go to the browser once a second at most, whichever page opens them', T, () => {
  let now = 10_000;
  const opened: string[] = [];
  const open = oncePerSecond(address => { opened.push(address); }, () => now);
  open('https://example.com/a');
  open('https://example.com/b');
  now += 999;
  open('https://example.com/c');
  now += 1;
  open('https://example.com/d');
  assert.deepEqual(opened, ['https://example.com/a', 'https://example.com/d']);
});
