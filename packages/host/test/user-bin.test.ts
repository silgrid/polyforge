// carries: packages/kernel/src/user-bin.ts
// The owner's ~/.local/bin leads the PATH the station hands its engine (steps), its session agents and its terminals:
// a tool installed there is the one that runs, ahead of a same-named one elsewhere, and it lives in HOME.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { withHomebrewBin, withUserBin } from '@polyforge/kernel';

const unix = { skip: process.platform === 'win32' && 'needs a POSIX shell', timeout: 10_000 };

test('~/.local/bin goes first on PATH, once, and the rest keeps its order', () => {
  assert.equal(withUserBin({ PATH: '/usr/bin:/h/.local/bin:/bin:/h/.local/bin' }, '/h').PATH, '/h/.local/bin:/usr/bin:/bin');
  assert.equal(withUserBin({ PATH: '/usr/bin::/bin' }, '/h').PATH, '/h/.local/bin:/usr/bin:/bin');
  assert.equal(withUserBin({}, '/h').PATH, '/h/.local/bin:/usr/local/bin:/usr/bin:/bin');
  // HOME of the environment names it when no home is given; nothing else changes.
  assert.deepEqual(withUserBin({ HOME: '/state/home', PATH: '/bin', LANG: 'C.UTF-8' }),
    { HOME: '/state/home', PATH: '/state/home/.local/bin:/bin', LANG: 'C.UTF-8' });
});

test('a Mac looks in Homebrew after ~/.local/bin, once; Linux does not', () => {
  const system = '/usr/bin:/bin';
  const mac = `/rel/bin:/h/.local/bin:/opt/homebrew/bin:${system}`;
  assert.equal(withHomebrewBin(`/rel/bin:/h/.local/bin:${system}`, '/h', 'darwin'), mac);
  assert.equal(withHomebrewBin(mac, '/h', 'darwin'), mac);
  assert.equal(withHomebrewBin(system, '/h', 'darwin'), `/opt/homebrew/bin:${system}`);
  assert.equal(withHomebrewBin(`/h/.local/bin:${system}`, '/h', 'linux'), `/h/.local/bin:${system}`);
});

test('a tool the owner put in ~/.local/bin runs ahead of a same-named one, from a fresh environment over the same HOME', unix, async t => {
  const root = await mkdtemp(join(tmpdir(), 'pf-user-bin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const system = join(root, 'usr-bin');
  for (const dir of [join(home, '.local', 'bin'), system]) await mkdir(dir, { recursive: true });
  await writeFile(join(home, '.local', 'bin', 'go'), '#!/bin/sh\necho owner-go\n', { mode: 0o755 });
  await writeFile(join(system, 'go'), '#!/bin/sh\necho system-go\n', { mode: 0o755 });
  // Two starts over the same HOME (a container replaced, the volume kept): each environment is built anew.
  for (let start = 0; start < 2; start++) {
    const env = withUserBin({ HOME: home, PATH: `${system}:/usr/bin:/bin` });
    assert.equal(execFileSync('/bin/sh', ['-c', 'command -v go; go'], { env, encoding: 'utf8' }),
      `${join(home, '.local', 'bin', 'go')}\nowner-go\n`);
  }
});
