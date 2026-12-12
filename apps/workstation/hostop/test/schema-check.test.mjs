import assert from 'node:assert/strict';
import test from 'node:test';
import { linuxPlatform } from '../linux.ts';
import { OpError } from '../operations.ts';

const home = '/home/fixture';
const store = `${home}/.local/state/polyforge/station/aihub/data`;
const version = '0.3.0-rc.5';

async function schema(code, stdout = '', stderr = '') {
  const p = linuxPlatform({ name: 'fixture', uid: 1000, home }, { id: 'schema', kind: 'upgrade', remote: false },
    async (file, args, cwd) => {
      assert.equal(file, `${home}/.local/lib/polyforge/releases/${version}/bin/pf`);
      assert.deepEqual(args, ['aihub', 'migrate', '--data-dir', store, '--check']);
      assert.equal(cwd, home);
      return { code, stdout, stderr };
    });
  return p.schema(version);
}

const newer = 'pf aihub migrate: aihub-schema-newer: the store carries schema version(s) [v0.999.0] this binary does not embed — nothing changed\n';
const locked = `pf aihub migrate: CORE-508: another aihub process holds ${store}/service.lock\n`;
const rejected = (code, stdout, stderr, reason = 'aihub-schema-check-failed') =>
  assert.rejects(schema(code, stdout, stderr), e => e instanceof OpError && e.message === reason);

test('AIHub exit 3 reports one pending version per stdout line', async () => {
  assert.equal(await schema(3, 'pending v0.999.0\n'), 'pending');
  assert.equal(await schema(3, 'pending v0.3.0\npending v0.3.16\npending v0.999.0\n'), 'pending');
});

test('AIHub current, newer and busy each retain a distinct result', async () => {
  assert.equal(await schema(0, 'aihub migrate: up to date\n'), 'current');
  assert.equal(await schema(1, '', newer), 'newer');
  await rejected(1, '', locked, 'aihub-lock-held');
});

test('malformed or mixed results cannot authorize migration or restore', async () => {
  for (const text of ['', 'pending v0.3.5', 'pending v0.3.5\r\n', '\npending v0.3.5\n', 'pending v0.3.5\n\n',
    'pending v0.3.5\nwarning\n', 'pending v0.3.5 \n', 'pending v0.03.5\n', 'pending v0.3.05\n',
    'pending v0.2.4\n', 'pending v1.3.0\n', 'pending v0.3.5-rc.1\n']) await rejected(3, text, '');
  await rejected(3, '', 'aihub-schema-pending\n');
  await rejected(3, 'pending v0.999.0\n', locked);
  await rejected(0, 'pending v0.999.0\n', '');
  await rejected(0, 'aihub migrate: up to date\n', 'warning\n');
  await rejected(0, `aihub migrate: no store at ${store} — nothing to migrate\n`, '');
  await rejected(1, 'pending v0.999.0\n', newer);
  await rejected(1, '', newer + 'warning\n');
  await rejected(1, '', 'pf aihub migrate: cannot open /fixture/aihub-schema-newer\n');
  await rejected(1, '', 'pf aihub migrate: cannot open /fixture/CORE-508\n');
  await rejected(2, '', locked);
  await rejected(-1, '', '');
  await rejected(1, '', 'pf aihub migrate: invalid schema record\n');
});
