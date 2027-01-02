import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { later } from '../../../test/fixtures/teardown.ts';
import { freePort } from './faces/http-station.ts';
import { stationProcess } from './station-process.ts';

const T = { timeout: 90_000 };
const minimalToml = () =>
  `[hub.default]\nserver = "http://127.0.0.1:9"\nuser_id = "usr_owner"\n\n[host]\ndefault_models = ["pi:fixture/strong"]\n`;
const minimalArgs = ['--server', 'http://127.0.0.1:9', '--api-key', 'k-port-retry', '--machine-id', 'm-port-retry'];

async function occupyPort(t: TestContext): Promise<number> {
  const blocker = createServer();
  blocker.listen(0, '127.0.0.1');
  await once(blocker, 'listening');
  later(t, () => new Promise<void>(resolve => blocker.close(() => resolve())));
  return (blocker.address() as AddressInfo).port;
}

test('stationProcess retries with a fresh port when the first chosen port is occupied', T, async t => {
  const p1 = await occupyPort(t);
  const tried: number[] = [];
  const pickPort = async () => {
    const port = tried.length === 0 ? p1 : await freePort();
    tried.push(port);
    return port;
  };

  const { child, exited, said, until, signIn } = await stationProcess(t, minimalToml, minimalArgs, pickPort);
  await until(() => said().includes('Workstation listening') || undefined, 30_000);

  assert.equal(tried.length, 2, `expected 2 port attempts, got ${JSON.stringify(tried)}`);
  assert.equal(tried[0], p1);
  assert.notEqual(tried[1], p1);

  const page = await signIn();
  const settings = await page('/api/settings');
  assert.equal(settings.status, 200, settings.text);

  child.kill('SIGTERM');
  assert.equal(await exited, 0, said());
});

test('stationProcess fails after 5 consecutive occupied ports', T, async t => {
  const p1 = await occupyPort(t);
  const tried: number[] = [];
  const pickPort = async () => {
    tried.push(p1);
    return p1;
  };

  await assert.rejects(async () => {
    const { until, said } = await stationProcess(t, minimalToml, minimalArgs, pickPort);
    await until(() => said().includes('Workstation listening') || undefined, 30_000);
  }, /Could not listen on the configured workstation address/);
  assert.equal(tried.length, 5, `expected 5 port attempts, got ${JSON.stringify(tried)}`);
});

test('stationProcess does not retry a non-port startup error', T, async t => {
  const tried: number[] = [];
  const pickPort = async () => {
    const port = await freePort();
    tried.push(port);
    return port;
  };

  await assert.rejects(async () => {
    const { until, said } = await stationProcess(t, minimalToml, [...minimalArgs, '--unknown-station-flag'], pickPort);
    await until(() => said().includes('Workstation listening') || undefined, 30_000);
  });
  assert.equal(tried.length, 1, `expected 1 attempt on non-port error, got ${JSON.stringify(tried)}`);
});
