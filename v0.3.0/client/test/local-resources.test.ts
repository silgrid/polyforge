import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import {
  defaultLimits, describeResources, kiriDaemons, kiriEnv, limitRange, limitsApplied, limitsIssue, listDaemons,
  LOCAL_RESOURCES_FILE, readSavedLimits, saveLimits, saveResources, stopDaemons, thisMac, wantedLimits,
} from '../src/main/local-resources.ts';

const mac = (cpus: number, memoryMiB: number) => ({ cpus, memoryMiB });
const profile = () => mkdtemp(join(tmpdir(), 'local resources '));

test('the defaults are 70 % of the Mac, rounded down, with at least one CPU', () => {
  assert.deepEqual(defaultLimits(mac(10, 16384)), { cpus: 7, memoryMiB: 11468 });
  assert.deepEqual(defaultLimits(mac(8, 8192)), { cpus: 5, memoryMiB: 5734 });
  // 0.7 × 70 is 48.99… in floating point; integer arithmetic gives 49.
  assert.equal(defaultLimits(mac(70, 65536)).cpus, 49);
  assert.equal(defaultLimits(mac(3, 16384)).cpus, 2);
  assert.equal(defaultLimits(mac(1, 16384)).cpus, 1);
  // Never under the 2048 MiB floor while the Mac has it.
  assert.equal(defaultLimits(mac(4, 2500)).memoryMiB, 2048);
  const own = thisMac();
  assert.ok(Number.isSafeInteger(own.cpus) && own.cpus >= 1 && Number.isSafeInteger(own.memoryMiB) && own.memoryMiB > 0);
  assert.deepEqual(defaultLimits(own), { cpus: Math.max(1, Math.floor(own.cpus * 7 / 10)), memoryMiB: Math.max(2048, Math.floor(own.memoryMiB * 7 / 10)) });
});

test('the range is 1 … the Mac\'s CPUs and 2048 MiB … 90 % of its memory, both ends included', () => {
  const machine = mac(10, 16384);
  assert.deepEqual(limitRange(machine), { cpus: { min: 1, max: 10 }, memoryMiB: { min: 2048, max: 14745 } });
  for (const value of [null, { cpus: 1, memoryMiB: 2048 }, { cpus: 10, memoryMiB: 14745 }, { memoryMiB: 8192, cpus: 4 }]) {
    assert.equal(limitsIssue(value, machine), undefined, JSON.stringify(value));
  }
  for (const cpus of [0, 11, 2.5, '4', -1]) assert.match(limitsIssue({ cpus, memoryMiB: 8192 }, machine)!, /^CPU 上限需为 1–10 /);
  for (const memoryMiB of [2047, 14746, 8192.5, null]) {
    assert.match(limitsIssue({ cpus: 4, memoryMiB }, machine)!, /^内存上限需为 2048–14745 /);
  }
  for (const value of [undefined, 'x', [], { cpus: 4 }, { cpus: 4, memoryMiB: 8192, extra: 1 }]) {
    assert.equal(limitsIssue(value, machine), '资源上限的格式不对。');
  }
  // Saved on a bigger Mac: brought into this one's range.
  assert.deepEqual(wantedLimits({ cpus: 16, memoryMiB: 60000 }, machine), { cpus: 10, memoryMiB: 14745 });
  assert.deepEqual(wantedLimits({ cpus: 2, memoryMiB: 4096 }, machine), { cpus: 2, memoryMiB: 4096 });
  assert.deepEqual(wantedLimits(null, machine), { cpus: 7, memoryMiB: 11468 });
  assert.deepEqual(kiriEnv({ cpus: 7, memoryMiB: 11468 }), { KIRI_CPUS: '7', KIRI_MEMORY_MIB: '11468' });
});

test('saved limits are a 0600 file that reads back; null removes it', async () => {
  const dir = await profile();
  const file = join(dir, LOCAL_RESOURCES_FILE);
  assert.equal(await readSavedLimits(dir), null);
  await saveLimits(dir, { cpus: 3, memoryMiB: 4096 });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schema: 1, cpus: 3, memoryMiB: 4096 });
  assert.deepEqual(await readSavedLimits(dir), { cpus: 3, memoryMiB: 4096 });
  // A save renames a new file into place (private-file.ts): never a half-written file, nothing left beside it.
  const before = (await stat(file)).ino;
  await saveLimits(dir, { cpus: 2, memoryMiB: 3000 });
  assert.notEqual((await stat(file)).ino, before);
  assert.deepEqual(await readSavedLimits(dir), { cpus: 2, memoryMiB: 3000 });
  assert.deepEqual(await readdir(dir), [LOCAL_RESOURCES_FILE]);
  await saveLimits(dir, null);
  assert.deepEqual(await readdir(dir), []);
  await saveLimits(dir, null);
});

test('a saved file that is not a plain 0600 file of this user, or does not parse, counts as no saved limits', async () => {
  const dir = await profile();
  const file = join(dir, LOCAL_RESOURCES_FILE);
  const body = JSON.stringify({ schema: 1, cpus: 3, memoryMiB: 4096 });
  await writeFile(file, body, { mode: 0o644 });
  await chmod(file, 0o644);
  assert.equal(await readSavedLimits(dir), null);
  for (const text of ['{', JSON.stringify({ schema: 2, cpus: 3, memoryMiB: 4096 }), JSON.stringify({ schema: 1, cpus: 0, memoryMiB: 4096 }),
    JSON.stringify({ schema: 1, cpus: 3, memoryMiB: 4096, more: 1 }), JSON.stringify({ schema: 1, cpus: '3', memoryMiB: 4096 })]) {
    await writeFile(file, text, { mode: 0o600 });
    await chmod(file, 0o600);
    assert.equal(await readSavedLimits(dir), null, text);
  }
  // A link is not followed, and a save replaces the link, not its target.
  const target = join(dir, 'elsewhere.json');
  await writeFile(target, body, { mode: 0o600 });
  await writeFile(file, '');
  const { rm } = await import('node:fs/promises');
  await rm(file);
  await symlink(target, file);
  assert.equal(await readSavedLimits(dir), null);
  await saveLimits(dir, { cpus: 1, memoryMiB: 2048 });
  assert.equal(await readFile(target, 'utf8'), body);
  assert.deepEqual(await readSavedLimits(dir), { cpus: 1, memoryMiB: 2048 });
});

test('saveResources checks the page\'s value against this Mac before it writes', async () => {
  const dir = await profile();
  const own = thisMac();
  assert.match((await saveResources(dir, { cpus: own.cpus + 1, memoryMiB: 2048 }) as { message: string }).message, /^CPU 上限需为/);
  assert.deepEqual(await readdir(dir), []);
  assert.deepEqual(await saveResources(dir, { cpus: 1, memoryMiB: limitRange(own).memoryMiB.min }), { ok: true });
  assert.deepEqual(await readSavedLimits(dir), { cpus: 1, memoryMiB: limitRange(own).memoryMiB.min });
  assert.deepEqual(await saveResources(dir, null), { ok: true });
  assert.deepEqual(await readdir(dir), []);
});

const engine = '/Users/me/Library/Application Support/Polyforge/kiri-runtime/Kiri.app/Contents/MacOS/kiri';
test('in ps output only the bundled kiri executable running `daemon` counts as bundled', () => {
  const listing = [
    '    1 /sbin/launchd',
    `  412 ${engine} daemon`,
    `  413 ${engine} engine start`,
    '  500 /Applications/Kiri.app/Contents/MacOS/kiri daemon',
    '  501 /Applications/Kiri.app/Contents/MacOS/kiri',
    `  502 ${engine}-copy daemon`,
    `  503 /bin/sh -c ${engine} daemon`,
    `  504 grep ${engine}`,
    `  505 ${engine} daemon --verbose`,
    `  506 /private/var/folders/x/Polyforge/kiri-runtime/Kiri.app/Contents/MacOS/kiri daemon`,
    '',
  ].join('\n');
  assert.deepEqual(kiriDaemons(listing, [engine]), { bundled: [412, 505], other: [500, 503, 506] });
  // userData behind a symlink: the resolved path counts too.
  assert.deepEqual(kiriDaemons(listing, [engine, '/private/var/folders/x/Polyforge/kiri-runtime/Kiri.app/Contents/MacOS/kiri']).bundled,
    [412, 505, 506]);
  assert.deepEqual(kiriDaemons('', [engine]), { bundled: [], other: [] });
});

test('Kiri\'s report matches the wanted limits: CPUs exactly, MemTotal a few percent under the ceiling', () => {
  const wanted = { cpus: 7, memoryMiB: 11468 };
  assert.equal(limitsApplied(undefined, wanted), undefined);
  assert.equal(limitsApplied({ cpus: 2, memoryMiB: 11200 }, wanted), false);
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 0 }, wanted), undefined);
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 11468 }, wanted), true);
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 11190 }, wanted), true);
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 11468 - 688 }, wanted), true);
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 11468 - 689 }, wanted), false);
  // Kiri's own default (half the Mac up to 8 GiB) is not 70 %.
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 7956 }, wanted), false);
  assert.equal(limitsApplied({ cpus: 7, memoryMiB: 11469 }, wanted), false);
  // At least 256 MiB of slack on a small ceiling.
  assert.equal(limitsApplied({ cpus: 1, memoryMiB: 2048 - 256 }, { cpus: 1, memoryMiB: 2048 }), true);

  const machine = mac(10, 16384);
  const none = { bundled: [], other: [] };
  assert.deepEqual(describeResources({ machine, saved: null, daemons: { bundled: [4], other: [] }, effective: { cpus: 7, memoryMiB: 11200 } }), {
    machine, defaults: { cpus: 7, memoryMiB: 11468 }, saved: null, range: limitRange(machine),
    effective: { cpus: 7, memoryMiB: 11200 }, engine: 'bundled', applied: true,
  });
  const saved = describeResources({ machine, saved: { cpus: 2, memoryMiB: 4096 }, daemons: { bundled: [4], other: [9] }, effective: { cpus: 7, memoryMiB: 11200 } });
  assert.equal(saved.engine, 'other');
  assert.equal(saved.applied, false);
  const asleep = describeResources({ machine, saved: null, daemons: none, effective: { cpus: 7, memoryMiB: 0 } });
  assert.equal('effective' in asleep, false);
  assert.equal(asleep.engine, 'none');
  assert.equal(asleep.applied, false);
});

test('stopping sends SIGTERM, then SIGKILL after the timeout, only to PIDs still listed as the bundled daemon', async () => {
  const sent: string[] = [];
  let listed = [7, 8];
  let survivesTerm = new Set<number>();
  const options = {
    list: async () => ({ bundled: listed, other: [99] }),
    signal: (pid: number, name: NodeJS.Signals) => {
      sent.push(`${name} ${pid}`);
      if (name === 'SIGKILL' || !survivesTerm.has(pid)) listed = listed.filter(item => item !== pid);
    },
    timeoutMs: 40, intervalMs: 5,
  };
  await stopDaemons(engine, [7, 8, 99], new AbortController().signal, options);
  assert.deepEqual(sent, ['SIGTERM 7', 'SIGTERM 8']);

  sent.length = 0;
  listed = [7, 8];
  survivesTerm = new Set([8]);
  await stopDaemons(engine, [7, 8], new AbortController().signal, options);
  assert.deepEqual(sent, ['SIGTERM 7', 'SIGTERM 8', 'SIGKILL 8']);

  // PID 7 is no longer the bundled daemon (gone, or reused by another process): it gets no signal.
  sent.length = 0;
  listed = [8];
  survivesTerm = new Set();
  await stopDaemons(engine, [7, 8], new AbortController().signal, options);
  assert.deepEqual(sent, ['SIGTERM 8']);

  // Aborting stops the wait.
  listed = [8];
  survivesTerm = new Set([8]);
  const abort = new AbortController();
  const stopping = stopDaemons(engine, [8], abort.signal, { ...options, timeoutMs: 60_000 });
  abort.abort();
  await assert.rejects(stopping, { name: 'AbortError' });
});

test('a real process running `<bundled kiri> daemon` is found with ps and stopped; another Kiri\'s is only listed', async (t) => {
  const dir = await profile();
  const fake = join(dir, 'kiri-runtime', 'Kiri.app', 'Contents', 'MacOS');
  await mkdir(fake, { recursive: true });
  const bundled = join(fake, 'kiri');
  // The fake daemon says "ready" once its SIGTERM handler is installed: ps lists the process as soon as it is spawned,
  // and a SIGTERM that arrives before the handler would end it by the signal instead of the graceful exit asserted below.
  await writeFile(join(dir, 'daemon'), 'process.on("SIGTERM", () => process.exit(0)); process.stdout.write("ready\\n"); setInterval(() => {}, 1e9);\n');
  const start = (argv0: string) => spawn(process.execPath, ['daemon'], { argv0, cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
  const ours = start(bundled);
  const theirs = start('/Applications/Kiri.app/Contents/MacOS/kiri');
  t.after(() => { ours.kill('SIGKILL'); theirs.kill('SIGKILL'); });
  await once(ours.stdout!, 'data');
  const found = async () => {
    for (let tries = 0; tries < 100; tries++) {
      const daemons = await listDaemons(bundled);
      if (daemons.bundled.includes(ours.pid!) && daemons.other.includes(theirs.pid!)) return daemons;
      await delay(50);
    }
    assert.fail('the fake daemons never showed up in ps');
  };
  const daemons = await found();
  assert.deepEqual(daemons.bundled, [ours.pid]);
  const exited = once(ours, 'exit');
  await stopDaemons(bundled, daemons.bundled, new AbortController().signal);
  assert.deepEqual(await exited, [0, null]);
  assert.equal(theirs.exitCode, null);
  assert.deepEqual((await listDaemons(bundled)).bundled, []);
});
