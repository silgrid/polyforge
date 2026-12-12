import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { accountPaths, pfWrapper } from '../linux.ts';
import { cleanupOrdinaryInstall } from '../ordinary-uninstall-linux.ts';

const ordinary = { skip: process.getuid() === 0 };

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'ordinary-cleanup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const account = { uid: process.getuid(), name: 'fixture', home };
  const { install, entry, state } = accountPaths(account);
  const bundle = join(install, 'releases/0.3.0-rc.5');
  const keep = { [join(state, 'host/hold')]: '', [join(state, 'host/host-op.json')]: 'operation',
    [join(state, 'aihub/data/sample')]: 'db', [join(home, 'workspace/sample')]: 'work' };
  for (const [path, text] of Object.entries({ ...keep, [entry]: pfWrapper(install), [join(bundle, 'hostop/hostop.mjs')]: 'fixture' })) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o700 });
  }
  return { account, install, entry, bundle, state, kept: () => {
    for (const [path, text] of Object.entries(keep)) assert.equal(readFileSync(path, 'utf8'), text);
  } };
}

test('deletes only the fixed installation and wrapper; absent paths are success', ordinary, t => {
  const f = fixture(t);
  symlinkSync(f.state, join(f.bundle, 'state-link'));
  for (let i = 0; i < 2; i++) {
    cleanupOrdinaryInstall(f.account);
    assert(!existsSync(f.install) && !existsSync(f.entry));
    assert(!existsSync(`${f.install}.uninstalled`));
    f.kept();
  }
});

test('rerun completes a partial deletion without the launch script or the wrapper', ordinary, t => {
  const f = fixture(t);
  rmSync(join(f.bundle, 'hostop'), { recursive: true });
  rmSync(dirname(f.entry), { recursive: true });
  assert(existsSync(f.install));
  cleanupOrdinaryInstall(f.account);
  assert(!existsSync(f.install) && !existsSync(f.entry));
  f.kept();
});

test('a mismatched wrapper or linked installation is refused', ordinary, t => {
  const f = fixture(t);
  writeFileSync(f.entry, 'different wrapper');
  assert.throws(() => cleanupOrdinaryInstall(f.account));
  assert(existsSync(f.install));
  writeFileSync(f.entry, pfWrapper(f.install));
  rmSync(f.install, { recursive: true });
  symlinkSync(f.state, f.install);
  assert.throws(() => cleanupOrdinaryInstall(f.account));
  assert(existsSync(f.entry));
  f.kept();
});
