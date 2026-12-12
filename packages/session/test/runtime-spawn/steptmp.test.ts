// steptmp.test.ts — a step's TMPDIR takes a unix socket however long the capsule's path is: the step is given a short
// link to <capsule>/artifacts/downloads/tmp, its files landing in the capsule; a root it cannot trust gets no link.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readdir, readlink, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { linkStepTMP, stepEnvAdditions, stepTMPDir, stepTMPLink, StepTMPLinkRoot } from '../../src/runtime/proc/index.ts';
import { cleanup, tempDir } from './helpers.ts';

const T = { timeout: 30_000 };
const run = promisify(execFile);

/** A capsule path as long as a deep workspace gives one: past 100 bytes. */
async function longCapsule(t: Parameters<typeof tempDir>[0]): Promise<string> {
  const capsule = join(await tempDir(t, 'pf-steptmp-'), 'a-workspace-with-a-rather-long-name', 'capsules', 'project-with-a-long-name-12345-abcdef');
  assert.ok(capsule.length > 100, capsule);
  await mkdir(stepTMPDir(capsule), { recursive: true });
  return capsule;
}

// what a service test does: a directory from mkdtemp under $TMPDIR, a socket in it
const listenUnder = `
const { mkdtempSync } = require('node:fs');
const { join } = require('node:path');
const net = require('node:net');
const dir = mkdtempSync(join(process.env.TMPDIR, 'pf-service-test-'));
const server = net.createServer().listen(join(dir, 'station.sock'), () => { console.log(dir); server.close(); });
server.on('error', (err) => { console.error(err.code); process.exit(1); });
`;

test('a step with a capsule path past 100 bytes can listen on a unix socket under its TMPDIR, the files in the capsule', T, async (t) => {
  const capsule = await longCapsule(t);
  const env = await stepEnvAdditions({}, { capsuleDir: capsule }, 'pi', '');
  cleanup(t, () => rm(stepTMPLink(capsule), { force: true }));
  assert.equal(await linkStepTMP(capsule), true);
  const { stdout } = await run(process.execPath, ['-e', listenUnder], { env: { PATH: process.env.PATH ?? '', TMPDIR: env.TMPDIR! } });
  const made = stdout.trim().split('/').pop()!;
  assert.ok((await readdir(stepTMPDir(capsule))).includes(made), 'the step\'s temporary directory is in the capsule');
  assert.ok(env.TMPDIR!.length < 40, env.TMPDIR);
});

test('the link is this user\'s, under a private root; links whose capsule is gone are dropped', T, async (t) => {
  const capsule = await longCapsule(t);
  const root = await tempDir(t, 'pf-steplink-');
  assert.equal(await linkStepTMP(capsule, root), true);
  const link = stepTMPLink(capsule, root);
  assert.equal(await readlink(link), stepTMPDir(capsule));
  assert.equal((await lstat(join(root, `pf-${process.getuid!()}`))).mode & 0o777, 0o700);
  const stale = join(root, `pf-${process.getuid!()}`, 'gone');
  await symlink(join(root, 'no-such-capsule'), stale);
  assert.equal(await linkStepTMP(capsule, root), true);
  assert.deepEqual(await readdir(join(root, `pf-${process.getuid!()}`)), [link.split('/').pop()]);
});

test('a link root others can write to gets no link: the step keeps the capsule path', T, async (t) => {
  const capsule = await longCapsule(t);
  const root = await tempDir(t, 'pf-steplink-');
  await mkdir(join(root, `pf-${process.getuid!()}`), { mode: 0o777 });
  await chmod(join(root, `pf-${process.getuid!()}`), 0o777);
  assert.equal(await linkStepTMP(capsule, root), false);
  assert.equal(StepTMPLinkRoot, '/tmp');
});
