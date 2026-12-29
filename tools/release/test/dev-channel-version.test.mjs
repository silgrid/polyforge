import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { promisify } from 'node:util';

const script = new URL('../lib/dev-channel-version.mjs', import.meta.url).pathname;
const envelope = payload => JSON.stringify({ key: 'dev-0000000000000000', payload: Buffer.from(JSON.stringify(payload)).toString('base64'), signature: '' });

async function run(origin, date) {
  const { stdout } = await promisify(execFile)(process.execPath, [script, '0.3.0', date], {
    env: { ...process.env, PF_DEV_CHANNEL_ORIGIN: origin }, encoding: 'utf8',
  });
  return stdout.trim();
}

test('chooses one above the highest same-day N on the dev channel, and starts at 1 when unreachable', async t => {
  const files = {
    '/channels/dev/index.json': envelope({ schema: 2, kind: 'channel-index', channel: 'dev', version: '0.3.0-dev.20261217.2' }),
    '/channels/dev/mac/manifest.json': envelope({ schema: 2, kind: 'mac-app', channel: 'dev', version: '0.3.0-dev.20261217.5' }),
    '/channels/dev/aihub/arm64/manifest.json': envelope({ schema: 2, kind: 'aihub', channel: 'dev', version: '0.3.0-dev.20261217.9' }),
    '/channels/dev/aihub/amd64/manifest.json': envelope({ schema: 2, kind: 'aihub', channel: 'dev', version: '0.3.0-dev.20261217.7' }),
    '/channels/dev/bundle/linux-amd64/manifest.json': envelope({ schema: 1, kind: 'native-host', channel: 'dev', version: '0.3.0-dev.20261218.4' }),
    '/channels/dev/android/manifest.json': envelope({ schema: 2, kind: 'android-apk', channel: 'dev', version: '0.3.0-dev.20261219.4' }),
    '/channels/dev/windows-client/windows-amd64/manifest.json': envelope({ schema: 2, kind: 'windows-client', channel: 'dev', version: '0.3.0-dev.20261220.2' }),
  };
  const server = createServer((request, response) => {
    const body = files[request.url];
    if (!body) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.equal(await run(origin, '20261217'), '0.3.0-dev.20261217.10');
  assert.equal(await run(origin, '20261218'), '0.3.0-dev.20261218.5');
  assert.equal(await run(origin, '20261219'), '0.3.0-dev.20261219.5');
  assert.equal(await run(origin, '20261220'), '0.3.0-dev.20261220.3');
  assert.equal(await run('http://127.0.0.1:9', '20261217'), '0.3.0-dev.20261217.1');
});
