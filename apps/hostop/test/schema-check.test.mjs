import assert from 'node:assert/strict';
import test from 'node:test';
import { linuxPlatform } from '../linux.ts';
import { OpError } from '../operations.ts';

const home = '/home/fixture';
const store = `${home}/.local/state/polyforge/station/aihub/data`;
const version = '0.3.0-rc.5';

async function schema(code, stdout = '', stderr = '') {
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'schema', kind: 'upgrade' },
    async (file, args, cwd) => {
      assert.equal(file, `${home}/.local/lib/polyforge/releases/${version}/bin/pf`);
      assert.deepEqual(args, ['--config', `${home}/.local/state/polyforge/station/config/config.toml`,
        '--socket', `${home}/.local/state/polyforge/station/engine/daemon.sock`, 'aihub', 'migrate', '--data-dir', store, '--check']);
      assert.equal(cwd, home);
      return { code, stdout, stderr };
    });
  return p.schema(version);
}

const rejected = (code, stderr, reason) => assert.rejects(schema(code, '', stderr), e => e instanceof OpError && e.message === reason);

test('the schema check reads the exit code', async () => {
  assert.equal(await schema(0, 'aihub migrate: up to date\n'), 'current');
  assert.equal(await schema(3, 'pending v0.999.0\n'), 'pending');
  assert.equal(await schema(1, '', 'pf aihub migrate: aihub-schema-newer: the store carries schema version(s) [v0.999.0]\n'), 'newer');
  await rejected(1, `pf aihub migrate: CORE-508: another aihub process holds ${store}/service.lock\n`, 'aihub-lock-held');
  await rejected(1, 'pf aihub migrate: invalid schema record\n', 'aihub-schema-check-failed');
  await rejected(2, '', 'aihub-schema-check-failed');
});
