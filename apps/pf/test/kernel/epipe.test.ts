// epipe.test.ts — a reader that closes early (`pf … | head`): pf ends at once, with no error text and exit code 0. Any
// other write error is still reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const main = JSON.stringify(new URL('../../src/main.ts', import.meta.url).href);
/** main() on `version`, then far more output than a pipe holds; one more second of life if nothing ends it. */
const program = `const { main } = await import(${main}); await main(['version']);
  for (let i = 0; i < 100; i++) process.stdout.write('x'.repeat(10_000) + '\\n');
  await new Promise(resolve => setTimeout(resolve, 1_000));`;
const shell = (tail: string) => spawnSync('bash', ['-c', `"$0" --conditions=source --input-type=module -e "$1" ${tail}`, process.execPath, program],
  { encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: '/nonexistent' } });

test('a closed reader ends pf quietly with exit code 0', { timeout: 30_000 }, () => {
  const r = shell('| head -1; exit "${PIPESTATUS[0]}"');
  assert.deepEqual([r.status, r.stdout, r.stderr], [0, 'dev\n', '']);
});

test('another write error still fails and says why', { timeout: 30_000, skip: !existsSync('/dev/full') }, () => {
  const r = shell('> /dev/full');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /ENOSPC/);
});

test('the AIHub binary gets the output pipe as pf got it: still a blocking one', { timeout: 30_000, skip: !existsSync('/proc/self/fdinfo') }, (t) => {
  const bundle = mkdtempSync(join(tmpdir(), 'pf-epipe-'));
  t.after(() => rmSync(bundle, { recursive: true, force: true }));
  for (const dir of ['bin', 'station/aihub']) mkdirSync(join(bundle, dir), { recursive: true });
  writeFileSync(join(bundle, 'bin/pf'), '');
  writeFileSync(join(bundle, 'station/aihub/aihub'), '#!/bin/sh\ngrep flags /proc/self/fdinfo/1\n', { mode: 0o755 });
  const handOver = `const { main } = await import(${main}); process.argv[1] = process.env.BIN; await main(['aihub']);`;
  const r = spawnSync('bash', ['-c', '"$0" --conditions=source --input-type=module -e "$1" | cat', process.execPath, handOver],
    { encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: '/nonexistent', BIN: join(bundle, 'bin/pf') } });
  const flags = /^flags:\s*([0-7]+)$/m.exec(r.stdout);
  assert.ok(flags, r.stdout + r.stderr);
  assert.equal(parseInt(flags[1]!, 8) & 0o4000, 0, 'O_NONBLOCK');
});
