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
  let stopped = () => {};
  return {
    calls, at: '', close: () => closed(), stop: () => stopped(),
    once: (_event: 'closed', listener: () => void) => { closed = listener; },
    show: () => { calls.push('show'); },
    focus: () => { calls.push('focus'); },
    async loadURL(address: string) { calls.push(`load ${address}`); },
    webContents: { getURL(): string { return window.at; }, reload: () => { calls.push('reload'); },
      once: (_event: 'did-stop-loading', listener: () => void) => { stopped = listener; } },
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
  const report = `${preview}/files/acme/report/`;
  open(origin, report);
  const first = window;
  first.at = report;
  assert.deepEqual([created, first.calls], [1, []]);
  const again = (address: string) => {
    first.calls.length = 0;
    open(origin, address);
    assert.equal(created, 1, address);
    return first.calls;
  };
  assert.deepEqual(again(report), ['reload', 'show', 'focus']);
  // Through the host's own origin, which sends it on: the same page.
  assert.deepEqual(again(`${origin}/files/acme/report/`), ['reload', 'show', 'focus']);
  // The user went elsewhere in it: the address asked for comes back.
  for (const elsewhere of [`${report}b.html`, `${report}#c`]) {
    first.at = elsewhere;
    assert.deepEqual(again(report), [`load ${report}`, 'show', 'focus'], elsewhere);
  }
  for (const [host, address] of [[origin, `${preview}/files/acme/report/#a`], [origin, `${preview}/files/acme/report/?x=1#a`],
    [origin, `${preview}/preview/5173/`], ['https://office.example.com', 'https://office.example.com:8443/files/acme/report/#a']]) {
    const before = created;
    open(host, address);
    assert.equal(created, before + 1, `${host} ${address}`);
  }
});

test('an address with a fragment is loaded anew and then shown at that place, wherever in the page its window is', T, () => {
  const windows = createPreviewWindows();
  const address = `${preview}/files/acme/report/#a`;
  const open = () => windows.open(origin, address, () => window = fakeWindow());
  open();
  for (const at of [address, `${preview}/files/acme/report/#b`, `${preview}/files/acme/report/`]) {
    window.at = at;
    window.calls.length = 0;
    open();
    assert.deepEqual(window.calls, ['reload', 'show', 'focus'], at);
    window.stop();
    assert.deepEqual(window.calls.slice(3), [`load ${address}`], at);
  }
  window.at = `${preview}/files/acme/report/b.html`;
  window.calls.length = 0;
  open();
  assert.deepEqual(window.calls, [`load ${address}`, 'show', 'focus']);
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
