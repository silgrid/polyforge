// carries: v0.3.0/client/src/main/workstation-url.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowsAppNavigation, workstationOrigin } from '../src/main/workstation-url.ts';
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
