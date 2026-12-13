import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installedButlerFiles } from '../src/butler.ts';
import { buildOfficialSet, OfficialFile, syncInstalled } from '@polyforge/pf-core/workflow';

test('the general handbook is the installed copy: an edit survives an upgrade that flags the newer one, and 恢复出厂 puts the shipped one back', { timeout: 10_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'butler-installed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const factory = join(root, 'bundle', 'workflows');
  const local = join(root, 'data', 'workflows');
  const ship = (handbook: string, release: string) => {
    rmSync(factory, { recursive: true, force: true });
    mkdirSync(join(factory, '_shared'), { recursive: true });
    mkdirSync(join(factory, '_butler'), { recursive: true });
    writeFileSync(join(factory, '_shared', 'x.md'), 'shared\n');
    writeFileSync(join(factory, '_butler', 'handbook.md'), handbook);
    writeFileSync(join(factory, '_butler', 'watch.mjs'), `// ${release}\n`);
    writeFileSync(join(factory, OfficialFile), JSON.stringify(buildOfficialSet(factory, release, null)));
    syncInstalled(factory, local);
  };
  ship('出厂 1\n', 'r1');
  const files = installedButlerFiles(factory, async () => join(local, '_butler'));
  const dir = (await files.dir({ workspace: '/ws', profile: 'default', project: 'alpha' }))!;
  assert.deepEqual(files.state(dir), { modified: false, factoryUpdated: false });

  files.write(dir, 'handbook.md', '我的手册\n');
  files.write(dir, 'watch.mjs', '// 我改过\n');
  assert.deepEqual(files.state(dir), { modified: true, factoryUpdated: false });
  assert.throws(() => files.write(dir, '../escape.md', 'x'), /可改的通用手册副本/);

  ship('出厂 2\n', 'r2');
  assert.equal(readFileSync(join(dir, 'handbook.md'), 'utf8'), '我的手册\n', 'the upgrade keeps the edit');
  assert.equal(readFileSync(join(dir, 'watch.mjs'), 'utf8'), '// 我改过\n', 'and the edited script');
  assert.deepEqual(files.state(dir), { modified: true, factoryUpdated: true });

  files.restore(dir, 'handbook.md');
  assert.equal(readFileSync(join(dir, 'handbook.md'), 'utf8'), '出厂 2\n');
  assert.equal(readFileSync(join(dir, 'watch.mjs'), 'utf8'), '// r2\n');
  assert.deepEqual(files.state(dir), { modified: false, factoryUpdated: false });

  const checkout = installedButlerFiles(join(root, 'checkout'), async () => join(root, 'checkout', '_butler'));
  assert.deepEqual(checkout.state(join(root, 'checkout', '_butler')), { modified: false, factoryUpdated: false });
  assert.throws(() => checkout.write(join(root, 'checkout', '_butler'), 'handbook.md', 'x'), /可改的通用手册副本/);
  assert.throws(() => checkout.restore(join(root, 'checkout', '_butler'), 'handbook.md'), /可改的通用手册副本/);
});
