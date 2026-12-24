// epipe.test.ts — a reader that closes early (`pf … | head`): pf ends at once, with no error text and exit code 0. Any
// other write error is still reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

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
