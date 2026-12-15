import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserPairingAllowed, pairingLinkTicket } from '../src/renderer/browser-pairing.ts';
import { appleMobile, browserDeviceName } from '../src/renderer/pwa.ts';

// The installable web app's pure parts (PWA lane): the browser's name in the device list, iPhone/iPad detection, the
// pairing link a Home Screen app pastes, and where a browser may pair (devices.ts browserSafe on the host).

const ua = {
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  ipadOS: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15',
  pixelChrome: 'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
  edgeAndroid: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Mobile Safari/537.36 EdgA/128.0.0.0',
  firefoxIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/133.0 Mobile/15E148 Safari/605.1.15',
};

test('a browser is named by device and browser; a Home Screen app as 主屏幕; iPadOS (a Mac with touch) as iPad', () => {
  assert.equal(browserDeviceName(ua.iphoneSafari), 'iPhone · Safari');
  assert.equal(browserDeviceName(ua.iphoneChrome), 'iPhone · Chrome');
  assert.equal(browserDeviceName(ua.firefoxIos), 'iPhone · Firefox');
  assert.equal(browserDeviceName(ua.iphoneSafari, 5, true), 'iPhone · 主屏幕');
  assert.equal(browserDeviceName(ua.ipadOS, 5), 'iPad · Safari');
  assert.equal(browserDeviceName(ua.ipadOS, 0), 'Mac · Safari');
  assert.equal(browserDeviceName(ua.pixelChrome), 'Android · Chrome');
  assert.equal(browserDeviceName(ua.samsung), 'Android · Samsung Internet');
  assert.equal(browserDeviceName(ua.edgeAndroid), 'Android · Edge');
  assert.equal(browserDeviceName(''), '设备 · 浏览器');
  for (const name of Object.values(ua).map(agent => browserDeviceName(agent))) assert.ok(name.length >= 1 && name.length <= 64, name);
  assert.equal(appleMobile(ua.iphoneChrome), true);
  assert.equal(appleMobile(ua.ipadOS, 5), true);
  assert.equal(appleMobile(ua.ipadOS, 0), false);
  assert.equal(appleMobile(ua.pixelChrome), false);
});

test('a pasted pairing link: only this host\'s address, only a whole v1 ticket', () => {
  const origin = 'https://polyforge.tail1234.ts.net';
  const ticket = 'Ab3_-'.repeat(9).slice(0, 43);
  assert.deepEqual(pairingLinkTicket(` ${origin}/app/pair#v1.${ticket}\n`, origin), { ticket });
  assert.deepEqual(pairingLinkTicket(`${origin}/app/pair/#v1.${ticket}`, origin), { ticket });
  // A pinned-certificate code (a remote host serving its own https): the browser ignores the pin after the ticket.
  assert.deepEqual(pairingLinkTicket(`${origin}/app/pair#v1.${ticket}.${'Cd4_-'.repeat(9).slice(0, 43)}`, origin), { ticket });
  assert.match((pairingLinkTicket(`${origin}/app/pair#v1.${ticket}.${'Cd4_-'.repeat(9).slice(0, 43)}.more`, origin) as { error: string }).error, /^这不是配对链接。/);
  assert.match((pairingLinkTicket(`${origin}/app/pair#v1.${ticket}.short`, origin) as { error: string }).error, /^这不是配对链接。/);
  for (const text of ['', 'hello', `${origin}/app/#v1.${ticket}`, `${origin}/app/pair#v1.short`, `${origin}/app/pair#v2.${ticket}`, `${origin}/app/pair`]) {
    assert.match((pairingLinkTicket(text, origin) as { error: string }).error, /^这不是配对链接。/, text);
  }
  assert.match((pairingLinkTicket(`http://192.168.1.20:30080/app/pair#v1.${ticket}`, origin) as { error: string }).error,
    /^这是另一个地址（http:\/\/192\.168\.1\.20:30080）的配对链接/);
});

test('a browser pairs over https, loopback or the tailnet, never cleartext across a LAN', () => {
  for (const origin of ['https://polyforge.tail1234.ts.net', 'http://127.0.0.1:30180', 'http://localhost:30180', 'http://100.101.102.103:30180', 'http://polyforge.tail1234.ts.net']) {
    assert.equal(browserPairingAllowed(origin), true, origin);
  }
  for (const origin of ['http://192.168.1.20:30080', 'http://example.com', 'http://100.128.0.1:30180']) assert.equal(browserPairingAllowed(origin), false, origin);
});
