// carries: apps/workstation/service/state-file.ts apps/workstation/service/model-connections.ts apps/workstation/launcher/common.mjs
// The host's processes run under umask 022 (boot/CONTRACT.md 附录 G): the files that hold credentials and the host's
// state stay private only because their writers give explicit modes. Each writer here runs under 022 whatever the
// runner's umask, and its file must still be 0600.
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
// @ts-expect-error The launcher is JavaScript (node: built-ins only, no declarations).
import { writeAtomic } from '../../launcher/common.mjs';
import { writePrivate } from '../model-connections.ts';
import { writeFileAtomic } from '../state-file.ts';

const mode = async (path: string) => (await stat(path)).mode & 0o777;

async function under022(t: TestContext): Promise<string> {
  const previous = process.umask(0o022);
  const dir = await mkdtemp(join(tmpdir(), 'pf-private-modes-'));
  t.after(async () => {
    process.umask(previous);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('the station\'s state files (auth sessions, devices, host-env…) are 0600 under umask 022', { timeout: 10_000 }, async t => {
  const dir = await under022(t);
  writeFileAtomic(join(dir, 'auth-sessions.json'), '{}\n');
  assert.equal(await mode(join(dir, 'auth-sessions.json')), 0o600);
});

test('a model connection\'s API key file is 0600 under umask 022', { timeout: 10_000 }, async t => {
  const dir = await under022(t);
  writePrivate(join(dir, 'auth.json'), { provider: { type: 'api_key', key: 'sk-test' } }, () => {});
  assert.equal(await mode(join(dir, 'auth.json')), 0o600);
});

test('stage 1\'s state files (selection, transition, AIHub state) are 0600 under umask 022', { timeout: 10_000 }, async t => {
  const dir = await under022(t);
  await writeAtomic(join(dir, 'state.json'), '{"enabled":true}\n');
  assert.equal(await mode(join(dir, 'state.json')), 0o600);
});
