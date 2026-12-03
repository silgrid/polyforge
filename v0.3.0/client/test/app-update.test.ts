// carries: v0.3.0/client/src/main/app-update.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAppUpdate, installCommand, installScript } from '../src/main/app-update.ts';
import type { AppUpdateChoice } from '../src/main/app-update.ts';
import { macPayload, testChannel } from './fixtures/channel-keys.ts';

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

type Envelope = ReturnType<typeof testChannel>['envelope'];

function fixture(options: { release?: string; live?: (envelope: Envelope) => Buffer | number; choice?: AppUpdateChoice; appDir?: string } = {}) {
  const { channel, envelope } = testChannel();
  const calls: unknown[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let hold = false;
  const live = options.live ? options.live(envelope) : envelope(macPayload('0.3.0-dev.27'));
  const update = createAppUpdate('release' in options ? options.release : '0.3.0-dev.26', options.appDir ?? '/Applications', {
    async fetch(url) {
      calls.push(['fetch', url]);
      if (hold) await gate;
      return typeof live === 'number' ? { status: live, body: Buffer.alloc(0) } : { status: 200, body: live };
    },
    async ask(offer) { calls.push(['ask', offer]); return options.choice ?? 'later'; },
    notice(message) { calls.push(['notice', message]); },
    copy(text) { calls.push(['copy', text]); },
    openExternal(url) { calls.push(['open', url]); },
    async runInstall(script) { calls.push(['install', script]); },
    changed() { calls.push('changed'); },
  }, channel);
  return { update, calls, hold: () => { hold = true; }, release: () => release() };
}

test('a newer mac app on the channel is offered with the version, its install command and the home page', async () => {
  const { update, calls } = fixture();
  assert.equal(update.available, true);
  await update.check();
  assert.deepEqual(calls.filter(call => call !== 'changed'), [
    ['fetch', 'https://dl.example.test/channels/dev/mac/manifest.json'],
    ['ask', { version: '0.3.0-dev.27', current: '0.3.0-dev.26', home: 'https://www.example.test',
      command: 'curl -fsSL https://www.example.test/install-mac.sh | sh' }],
  ]);
});

test('the choices: run the installer in Terminal, copy its command, open the home page, or later', async () => {
  for (const [choice, expected] of [
    ['install', ['install', installScript('curl -fsSL https://www.example.test/install-mac.sh | sh')]],
    ['copy', ['copy', 'curl -fsSL https://www.example.test/install-mac.sh | sh']],
    ['home', ['open', 'https://www.example.test']],
  ] as const) {
    const { update, calls } = fixture({ choice });
    await update.check();
    assert.deepEqual(calls.filter(call => call !== 'changed').at(-1), expected, choice);
  }
  const { update, calls } = fixture({ choice: 'later' });
  await update.check();
  assert.ok(!calls.some(call => Array.isArray(call) && ['install', 'copy', 'open', 'notice'].includes(call[0] as string)));
});

test('the same or an older version says the app is up to date', async () => {
  for (const version of ['0.3.0-dev.26', '0.3.0-dev.9']) {
    const { update, calls } = fixture({ live: envelope => envelope(macPayload(version)) });
    await update.check();
    assert.deepEqual(calls.filter(call => Array.isArray(call) && call[0] !== 'fetch'), [['notice', '已是最新版本（0.3.0-dev.26）']], version);
  }
});

test('an envelope that does not verify, is missing, or the channel unreachable: a failure notice, no offer', async () => {
  const other = testChannel();
  for (const live of [other.envelope(macPayload('0.3.0-dev.99')), 404, 500, Buffer.from('{')]) {
    const { update, calls } = fixture({ live: () => live });
    await update.check();
    assert.ok(!calls.some(call => Array.isArray(call) && call[0] === 'ask'), String(live));
    assert.deepEqual(calls.filter(call => Array.isArray(call) && call[0] === 'notice'),
      [['notice', '无法检查 Polyforge 更新。请检查网络后重试。']], String(live));
  }
});

test('a mac app for another architecture is not offered', async () => {
  const { update, calls } = fixture({ live: envelope => envelope(macPayload('0.3.0-dev.30', { arch: 'x64' })) });
  await update.check();
  assert.ok(!calls.some(call => Array.isArray(call) && call[0] === 'ask'));
  assert.deepEqual(calls.filter(call => call !== 'changed').at(-1), ['notice', '无法检查 Polyforge 更新。请检查网络后重试。']);
});

test('one check at a time; busy while it runs', async () => {
  const { update, calls, hold, release } = fixture();
  hold();
  const first = update.check();
  await settle();
  assert.equal(update.busy, true);
  await update.check();
  assert.equal(calls.filter(call => Array.isArray(call) && call[0] === 'fetch').length, 1);
  release();
  await first;
  assert.equal(update.busy, false);
});

test('no release (a package without the local host): no check at all', async () => {
  const { update, calls } = fixture({ release: undefined });
  assert.equal(update.available, false);
  await update.check();
  assert.deepEqual(calls, []);
});

test('the install command names the app\'s folder when it is not /Applications, quoted for the shell', () => {
  const channel = { home: 'https://polyforge.silgrid.ai' };
  assert.equal(installCommand('/Applications', channel), 'curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh');
  assert.equal(installCommand("/Users/o'neil/My Apps", channel),
    "curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | PF_APP_DIR='/Users/o'\\''neil/My Apps' sh");
  assert.equal(installScript('X'), "#!/bin/sh\n# Polyforge 新版本安装\nX\nstatus=$?\nprintf '\\n按回车键关闭窗口。'\nread -r _\nexit $status\n");
});

test('the check answers its outcome (Settings → 主机 →「镜像版本」 shows it) after the same dialogs as the menu', async () => {
  assert.deepEqual(await fixture().update.check(), { status: 'offered', current: '0.3.0-dev.26', version: '0.3.0-dev.27' });
  assert.deepEqual(await fixture({ live: envelope => envelope(macPayload('0.3.0-dev.26')) }).update.check(),
    { status: 'latest', current: '0.3.0-dev.26' });
  assert.deepEqual(await fixture({ live: () => 500 }).update.check(), { status: 'failed' });
  assert.deepEqual(await fixture({ release: undefined }).update.check(), { status: 'unavailable' });
  const { update, hold, release } = fixture();
  hold();
  const first = update.check();
  await settle();
  assert.deepEqual(await update.check(), { status: 'busy' });
  release();
  await first;
});
