// carries: packages/settings/src/config.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readConfig, type HostTlsProbe } from '../src/config.ts';

// A native release answers https when <state>/host/tls holds the station's own certificate pair; the entry probes
// the files (settings imports no host package) and passes the answer as readConfig's third argument.

const key = 'fixture-only-host-key';
const version = '0.3.0-tls';

/** A release tree readConfig accepts, with a state directory holding a host key. */
async function native(env: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-settings-tls-'));
  const release = join(root, 'install/releases', version);
  await mkdir(join(release, 'web'), { recursive: true });
  await mkdir(join(root, 'state/host'), { recursive: true });
  await writeFile(join(release, '.release.json'), JSON.stringify({ version, minClient: version }));
  await writeFile(join(root, 'state/host/host-key'), `${key}\n`, { mode: 0o600 });
  return { root, release, state: join(root, 'state'),
    env: { PF_STATION_STATE: join(root, 'state'), PF_STATION_ORIGIN: 'https://203.0.113.7:30143',
      PF_STATION_PORT: '30143', ...env } };
}

/** The pair's two paths under the state, with `found` of them present. */
const probe = (found: 0 | 1 | 2): HostTlsProbe => state => ({ cert: join(state, 'host/tls/server.crt'),
  key: join(state, 'host/tls/server.key'), found });

test('a release with a complete pair binds all interfaces and https loopback origins', async t => {
  const { root, release, state, env } = await native();
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = readConfig(env, release, probe(2));
  assert.equal(config.host, '0.0.0.0');
  assert.equal(config.native!.local.origin, 'https://127.0.0.1:30143');
  assert.equal(config.native!.localPreview.origin, 'https://127.0.0.1:30144');
  assert.deepEqual(config.native?.tls, { cert: join(state, 'host/tls/server.crt'), key: join(state, 'host/tls/server.key') });
  assert.equal(config.origin.origin, 'https://203.0.113.7:30143');
  assert.equal(config.previewOrigin?.origin, 'https://203.0.113.7:8443');
});

test('a release with one file of the pair fails the boot naming the directory', async t => {
  const { root, release, env } = await native();
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.throws(() => readConfig(env, release, probe(1)), { message: 'host/tls must hold both server.crt and server.key.' });
});

test('a release with no pair keeps the loopback http listener, with or without a probe', async t => {
  const { root, release, env } = await native();
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const config of [readConfig(env, release, probe(0)), readConfig(env, release)]) {
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.native!.local.origin, 'http://127.0.0.1:30143');
    assert.equal(config.native!.localPreview.origin, 'http://127.0.0.1:30144');
    assert.equal(config.native?.tls, undefined);
    assert.equal(config.previewOrigin?.origin, 'https://203.0.113.7:8443');
  }
});
