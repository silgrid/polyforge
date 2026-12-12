// carries: apps/desktop/src/main/workstation-url.ts, apps/desktop/src/shared/client-app-bridge.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowsAppNavigation, allowsPermission, HOST_PAGE_PERMISSIONS, isExternalWebPage, isFeedbackIssuePage, isPageBlob, isPreviewPage, isTailscaleLoginPage, isWebTabFrame, previewExit, workstationOrigin } from '../src/main/workstation-url.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

const { err } = WORKSTATION_COPY;

test('a remote host is any root HTTP or HTTPS origin, written the way the installer writes it', () => {
  for (const [address, origin] of [
    ['https://office.example.com', 'https://office.example.com'],
    ['https://Office.Example.COM:8443/', 'https://office.example.com:8443'],
    ['  https://office.example.com:443  ', 'https://office.example.com'],
    ['https://office.example.com.:8443', 'https://office.example.com:8443'],
    ['http://10.0.0.5:30141', 'http://10.0.0.5:30141'],
    ['HTTP://LAN-Box.local', 'http://lan-box.local'],
    ['http://lan-box.local:80/', 'http://lan-box.local'],
    ['http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['http://localhost:30144', 'http://localhost:30144'],
    ['https://[::1]:9443', 'https://[::1]:9443'],
  ]) assert.equal(workstationOrigin(address), origin, address);
});

test('paths, queries, credentials, other schemes and this Mac\'s own host are refused with the page\'s sentence', () => {
  for (const [address, message] of [
    ['https://office.example.com/app/', err.root],
    ['https://office.example.com/?', err.root],
    ['https://office.example.com/a/..', err.root],
    ['https://office.example.com#top', err.root],
    ['https://user@office.example.com', err.root],
    ['https://user:secret@office.example.com', err.root],
    ['https://office.example.com\\app', err.root],
    ['ftp://office.example.com', err.address],
    ['office.example.com', err.address],
    ['https://', err.address],
    ['https://office example.com', err.address],
    ['', err.address],
    [`https://${'a'.repeat(2048)}.com`, err.address],
    ['http://127.0.0.1:30143', err.isLocal],
    ['http://127.0.0.1:30143/', err.isLocal],
  ]) assert.throws(() => workstationOrigin(address), { message }, address);
  for (const value of [undefined, null, 42, {}, ['https://office.example.com']]) {
    assert.throws(() => workstationOrigin(value), { message: err.address });
  }
});

test('a host window stays on its own origin\'s /app/ pages, over HTTP or HTTPS', () => {
  const remote = 'https://office.example.com:8443';
  const lan = 'http://10.0.0.5:30141';
  const local = 'http://127.0.0.1:30143';
  for (const [origin, address] of [
    [remote, `${remote}/app/`],
    [remote, `${remote}/app/sessions/abc?tab=files#top`],
    [lan, `${lan}/app/`],
    [lan, `${lan}/app/settings`],
    [local, `${local}/app/`],
    [local, `${local}/app/?view=memory`],
  ]) assert.equal(allowsAppNavigation(origin, address), true, address);
  for (const [origin, address] of [
    [remote, `${remote}/outside`],
    [remote, `${remote}/app`],
    [remote, 'https://office.example.com/app/'],
    [remote, 'http://office.example.com:8443/app/'],
    [remote, `https://user@office.example.com:8443/app/`],
    [remote, `${remote}/app/..%2f..%2fapi`],
    [remote, `${remote}/app/%5Capi`],
    [lan, 'https://10.0.0.5:30141/app/'],
    [lan, 'http://10.0.0.6:30141/app/'],
    [local, 'http://localhost:30143/app/'],
    [local, 'file:///app/'],
    [remote, 'not a url'],
  ]) assert.equal(allowsAppNavigation(origin, address), false, address);
});

test('a host session grants its own origin the clipboard (write and read) and nothing else', () => {
  const remote = 'https://office.example.com:8443';
  const local = 'http://127.0.0.1:30143';
  assert.deepEqual(HOST_PAGE_PERMISSIONS, ['clipboard-sanitized-write', 'clipboard-read']);
  // A request carries the frame's URL, a check its origin (Chromium writes it with a trailing slash).
  for (const [origin, requesting] of [[remote, `${remote}/app/`], [remote, `${remote}/`], [remote, remote], [local, `${local}/app/settings`]]) {
    for (const permission of HOST_PAGE_PERMISSIONS) assert.equal(allowsPermission(origin, permission, requesting), true, `${permission} ${requesting}`);
    // Embedded by the host itself: still the host's page.
    assert.equal(allowsPermission(origin, 'clipboard-read', requesting, `${origin}/`), true);
  }
  // Every other permission, even for the host's own page: the pre-existing refusals stay.
  for (const permission of ['deprecated-sync-clipboard-read', 'notifications', 'media', 'geolocation', 'openExternal', 'fullscreen',
    'pointerLock', 'fileSystem', 'unknown', 'clipboard-write', '']) {
    assert.equal(allowsPermission(remote, permission, `${remote}/app/`), false, permission);
  }
  // Another origin (scheme, host or port), a frame another origin embeds, an opaque or a missing requester.
  for (const [requesting, embedding] of [
    ['https://office.example.com/app/', undefined], ['http://office.example.com:8443/app/', undefined],
    ['https://evil.example.com:8443/app/', undefined], ['https://office.example.com.evil.example.com:8443/', undefined],
    [`${remote}/app/`, 'https://evil.example.com/'], [`${remote}/app/`, 'null'],
    ['null', undefined], ['data:text/html,x', undefined], ['file:///app/', undefined], ['', undefined], [undefined, undefined],
  ] as const) {
    for (const permission of HOST_PAGE_PERMISSIONS) {
      assert.equal(allowsPermission(remote, permission, requesting, embedding), false, `${permission} ${requesting} in ${embedding}`);
    }
  }
});

test('设置 → 对外访问 opens only https pages on exactly login.tailscale.com in the browser', () => {
  for (const address of ['https://login.tailscale.com/a/1f2e3d4c5b6a', 'https://login.tailscale.com/admin/machines',
    'https://login.tailscale.com/f/serve?node=n1234', 'https://LOGIN.tailscale.com/a/x', 'https://login.tailscale.com:443/a/x']) {
    assert.equal(isTailscaleLoginPage(address), true, address);
  }
  for (const address of ['http://login.tailscale.com/a/x', 'https://login.tailscale.com.example.com/a/x', 'https://evil.login.tailscale.com/a/x',
    'https://user@login.tailscale.com/a/x', 'https://user:pass@login.tailscale.com/a/x', 'https://login.tailscale.com:8443/a/x',
    'https://login.tailscale.com./a/x', 'https://login-tailscale.com/a/x', 'https://tailscale.com/', 'javascript:alert(1)',
    'wss://login.tailscale.com/', 'login.tailscale.com/a/x', '']) {
    assert.equal(isTailscaleLoginPage(address), false, address);
  }
});

test('a feedback issue page is the repository\'s new-issue form or the user\'s own issues, on github.com over https only', () => {
  for (const address of [
    'https://github.com/silgrid/polyforge/issues/new?title=x&body=y', 'https://github.com/silgrid/polyforge/issues/new',
    'https://github.com/silgrid/polyforge/issues?q=is%3Aissue+author%3A%40me',
  ]) {
    assert.equal(isFeedbackIssuePage(address), true, address);
  }
  for (const address of [
    'http://github.com/silgrid/polyforge/issues/new', 'https://github.com/other/polyforge/issues/new', 'https://github.com/silgrid/polyforge/issues/1',
    'https://github.com/silgrid/polyforge/issues/new/choose', 'https://github.com.example.com/silgrid/polyforge/issues/new',
    'https://user@github.com/silgrid/polyforge/issues/new', 'https://github.com:8443/silgrid/polyforge/issues/new',
    'https://gist.github.com/silgrid/polyforge/issues/new', 'https://github.com/silgrid/polyforge/issues?q=is%3Aopen', 'javascript:alert(1)', '',
  ]) {
    assert.equal(isFeedbackIssuePage(address), false, address);
  }
});

test('a page blob is a blob: URL its host\'s own page made: same scheme, host and port, no credentials', () => {
  const origin = 'https://host.example.ts.net';
  assert.equal(isPageBlob(origin, `${'blob:'}${origin}/9f1c2d3e-0000-4000-8000-000000000000`), true);
  assert.equal(isPageBlob('http://127.0.0.1:30141', 'blob:http://127.0.0.1:30141/abc'), true);
  for (const address of [
    'blob:https://other.example/x', 'blob:http://host.example.ts.net/x', 'blob:https://host.example.ts.net:8443/x', 'blob:null/x',
    'blob:https://user:pw@host.example.ts.net/x', `${origin}/app/x.png`, 'data:image/png;base64,iVBORw0KGgo=', 'not a url', '',
  ]) assert.equal(isPageBlob(origin, address), false, address);
});

test('a preview the Mac app opens in a window of its own: the host name\'s /preview/<port>/ pages only, its preview origin\'s too', { timeout: 10_000 }, () => {
  const origin = 'https://office.example.com:8443';
  for (const address of [`${origin}/preview/5173/`, `${origin}/preview/5173/src/main.ts?t=1#x`, 'http://127.0.0.1:30141/preview/65535/',
    // The preview origin: the same scheme and name on another port.
    'https://office.example.com:8444/preview/5173/', 'https://office.example.com/preview/5173/', 'http://127.0.0.1:30144/preview/5173/',
    // A workspace's static page, on the host origin (which redirects) or its preview origin.
    `${origin}/files/acme/report/`, 'https://office.example.com:8444/files/acme/report/index.html']) {
    assert.equal(isPreviewPage(address.startsWith('http://') ? 'http://127.0.0.1:30141' : origin, address), true, address);
  }
  for (const address of [`${origin}/preview/5173`, `${origin}/preview/0/`, `${origin}/preview/05173/`, `${origin}/preview/abc/`,
    `${origin}/app/`, `${origin}/api/preview/ports`, `${origin}/preview/5173%2f..%2fapp/`, 'https://evil.example.com:8443/preview/5173/',
    'http://office.example.com:8444/preview/5173/', 'https://office.example.com.evil.example/preview/5173/',
    `https://user@office.example.com:8443/preview/5173/`, `blob:${origin}/preview/5173/`, `${origin}/files/acme`, `${origin}/files/`,
    `${origin}/files/acme%2f..%2fapp/`, 'https://evil.example.com:8443/files/acme/report/']) {
    assert.equal(isPreviewPage(origin, address), false, address);
  }
});

test('a host page\'s subframe goes only to its preview origin\'s frame page and previews: another origin than the page', { timeout: 10_000 }, () => {
  const origin = 'http://127.0.0.1:30143';
  for (const address of ['http://127.0.0.1:30144/frame/?to=%2Fpreview%2F5173%2F', 'http://127.0.0.1:30144/preview/5173/',
    'http://127.0.0.1:30144/preview/5173/a?b#c']) {
    assert.equal(isWebTabFrame(origin, address), true, address);
  }
  // The page's own origin never: a dev page in a frame of it would reach the app's bridges through `parent`.
  for (const address of [`${origin}/preview/5173/`, `${origin}/frame/?to=%2Fpreview%2F5173%2F`, `${origin}/app/`,
    'http://127.0.0.1:30144/app/', 'http://127.0.0.1:30144/api/sessions', 'http://127.0.0.1:30144/frame/x', 'http://127.0.0.1:30144/frame',
    'http://localhost:30144/preview/5173/', 'https://127.0.0.1:30144/preview/5173/', 'http://u:p@127.0.0.1:30144/preview/5173/',
    'https://example.com/', 'about:blank', 'javascript:alert(1)', 'not a url', '']) {
    assert.equal(isWebTabFrame(origin, address), false, address);
  }
});

test('a link out of a preview the Mac app hands to the system browser: http(s) of another origin, no credentials (PORTS B3)', { timeout: 10_000 }, () => {
  const origin = 'https://office.example.com:8443';
  for (const address of ['https://vitejs.dev/guide/', 'http://example.com/', 'https://office.example.com/docs', 'http://office.example.com:8443/x']) {
    assert.equal(isExternalWebPage(origin, address), true, address);
  }
  for (const address of [`${origin}/app/`, `${origin}/preview/5173/`, 'https://user:pw@example.com/', 'file:///etc/passwd', 'javascript:alert(1)',
    'mailto:a@example.com', `blob:${origin}/x`, 'not a url', '']) {
    assert.equal(isExternalWebPage(origin, address), false, address);
  }
});

test('where a preview window\'s page may go: another preview, the host\'s window, the system browser only for a new window it asks for (PORTS B3)', { timeout: 10_000 }, () => {
  const origin = 'https://office.example.com:8443';
  const cases: [string, 'navigate' | 'window', ReturnType<typeof previewExit>][] = [
    [`${origin}/preview/5174/`, 'navigate', 'preview'],
    [`${origin}/preview/5174/`, 'window', 'preview'],
    [`${origin}/app/`, 'navigate', 'host'],
    [`${origin}/app/`, 'window', 'host'],
    // A page's own script can navigate it with no click (an OAuth redirect, a tracker): that never leaves the app.
    ['https://vitejs.dev/guide/', 'navigate', 'refuse'],
    // A link with target=_blank (a new window) goes to the system browser.
    ['https://vitejs.dev/guide/', 'window', 'browser'],
    ['javascript:alert(1)', 'window', 'refuse'],
    [`${origin}/api/sessions`, 'window', 'refuse'],
  ];
  for (const [address, how, where] of cases) assert.equal(previewExit(origin, address, how), where, `${how} ${address}`);
});
