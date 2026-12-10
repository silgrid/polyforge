// carries: apps/workstation/launcher/supervise.mjs
// The resident stage 1 end to end: a temporary image whose bundle.mjs is the stage 0 stand-in (test/stage0.mjs),
// releases that carry this launcher, the fake pf / AIHub / station / tailscaled (one station with its engine, CONTRACT
// 附录 D), a signed channel, all inside a private network and mount namespace (test/driver.mjs, hub-run.mjs). Stage 1
// records a switch and exits 75; the stand-in runs the trial and starts the old release in rollback mode on failure.
// This file: tailscaled, the fourth supervised component, alone and across a switch.
import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { hubRun, testReadyMs } from './hub-run.mjs';

const tsArgs = ts => ['--tun=userspace-networking', `--statedir=${ts}/state`, `--socket=${ts}/tailscaled.sock`, '--port=0',
  '--no-logs-no-support'];
const tsEnv = ['HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'LANG', 'LC_ALL', 'NO_PROXY', 'PATH', 'SSL_CERT_DIR', 'SSL_CERT_FILE', 'TS_LOGS_DIR',
  'TZ', 'http_proxy', 'https_proxy', 'no_proxy'];
const tsEvents = (run, event) => run.tsEvents.filter(entry => entry.event === event).map(entry => entry.version);

test('tailscaled starts and stops as the fourth component, keeps its switch across launcher restarts, restarts with backoff and rotates its log',
  async t => {
    const run = await hubRun(t, { tailscale: { versions: ['1.2.3'], current: '1.2.3' }, plan: [
      { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'start', 'Bad_Host'] },
      { do: 'cli', args: ['tailscale', 'start', 'polyforge'] }, { do: 'backend' }, { do: 'pids' }, { do: 'ls' },
      { do: 'stop' }, { do: 'pids' },
      { do: 'write', path: 'tailscale/fixture.json', value: '{"1.2.3":{"spam":11264}}' },
      { do: 'start' }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 },
      { do: 'write', path: 'tailscale/fixture.json', value: '{}' },
      { do: 'kill-ts' }, { do: 'until', what: 'tailscale', state: 'failed', ms: 3000 },
      { do: 'until', what: 'tailscale', state: 'running', ms: 20_000 },
      { do: 'cli', args: ['tailscale', 'stop'] }, { do: 'pids' }, { do: 'stop' },
      { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'stop' },
    ] });
    const [initial, invalid, started, backend, pids, listing, exit1, gone, booted, failed, back, stopped, none, exit2,
      kept, exit3] = run.out;
    assert.deepEqual(initial.stdout, { enabled: false, state: 'disabled', version: '1.2.3' }, run.diagnostics);
    assert.deepEqual([invalid.code, invalid.stdout, invalid.stderr.at(-1)], [1, undefined, 'tailscale-hostname-invalid']);
    assert.deepEqual([started.code, started.stdout], [0, { enabled: true, state: 'running', hostname: 'polyforge', version: '1.2.3' }]);
    assert.equal(backend.state, 'NeedsLogin');
    assert.equal(pids.pids.length, 1);
    assert.deepEqual(listing.entries.map(entry => `${entry.name} ${entry.type}`), ['bin dir', 'current file', 'events.jsonl file',
      'remote.json file', 'state dir', 'tailscaled.log file', 'tailscaled.sock socket']);
    // A launcher stop ends tailscaled; the next launcher starts it again from remote.json.
    assert.deepEqual([exit1.exit, gone.pids, exit2.exit, exit3.exit], [0, [], 0, 0]);
    assert.equal(booted.status.state, 'running');
    assert.deepEqual([failed.status.state, failed.status.reason, failed.status.version], ['failed', 'tailscale-start-failed', '1.2.3']);
    assert.ok(failed.status.log.length <= 50 && failed.status.log.some(line => /launcher: tailscaled 1\.2\.3 exited \(SIGKILL\)/.test(line)),
      JSON.stringify(failed.status.log));
    assert.ok(back.status.state === 'running' && back.ms >= 3000, JSON.stringify(back));
    assert.deepEqual([stopped.code, stopped.stdout], [0, { enabled: false, state: 'stopped', hostname: 'polyforge', version: '1.2.3' }]);
    assert.deepEqual(none.pids, []);
    // Off persists: the third launcher starts nothing.
    assert.deepEqual(kept.stdout, { enabled: false, state: 'stopped', hostname: 'polyforge', version: '1.2.3' });
    assert.deepEqual(tsEvents(run, 'start'), ['1.2.3', '1.2.3', '1.2.3']);
    assert.deepEqual(tsEvents(run, 'term'), ['1.2.3', '1.2.3']);
    assert.match(run.diagnostics, /launcher tailscale-exited\nlauncher tailscale-start-failed\n/);
    for (const start of run.tsEvents.filter(entry => entry.event === 'start')) {
      assert.deepEqual([start.args, start.cwd, start.home, start.logs], [tsArgs(run.ts), run.ts, `${run.ts}/state`, `${run.ts}/state`]);
      assert.ok(start.env.every(key => tsEnv.includes(key)), start.env.join(' '));
    }
    assert.deepEqual(JSON.parse(await readFile(join(run.ts, 'remote.json'), 'utf8')), { enabled: false, hostname: 'polyforge' });
    for (const [path, mode] of [['', 0o700], ['state', 0o700], ['remote.json', 0o600], ['tailscaled.log', 0o600], ['tailscaled.log.1', 0o600]]) {
      assert.equal((await stat(join(run.ts, path))).mode & 0o777, mode, path);
    }
    // 11 MiB at one start: the log turned over once and neither file passes 10 MiB.
    for (const name of ['tailscaled.log', 'tailscaled.log.1']) assert.ok((await stat(join(run.ts, name))).size <= 10 * 1024 * 1024, name);
    assert.match(await readFile(join(run.ts, 'tailscaled.log'), 'utf8'), /fake tailscaled 1\.2\.3 starting/);
  });

test('tailscale status answers at once while a slow start holds the tailscale lock, which the hub does not share',
  async t => {
    const run = await hubRun(t, { tailscale: { versions: ['1.2.3'] }, plan: [
      { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'start'] },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'write', path: 'tailscale/current', value: '1.2.3\n' },
      { do: 'write', path: 'tailscale/fixture.json', value: '{"1.2.3":{"delay":4000}}' },
      { do: 'cli', args: ['tailscale', 'start'], background: true }, { do: 'sleep', ms: 1500 },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'stop'] }, { do: 'cli', args: ['aihub', 'status'] },
      { do: 'raw', input: { command: 'tailscale', action: 'restart', hostname: 'polyforge' } },
      { do: 'raw', input: { command: 'tailscale', action: 'status' } },
      { do: 'join' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'stop' },
    ] });
    const [missing, refused, still, during, busy, hub, invalid, raw, started, after] = run.out;
    assert.deepEqual([missing.code, missing.stdout], [0, { enabled: false, state: 'not-installed' }], run.diagnostics);
    assert.deepEqual([refused.code, refused.stderr.at(-1)], [1, 'tailscale-not-installed']);
    assert.deepEqual(still.stdout, missing.stdout);
    assert.deepEqual([during.code, during.stdout], [0, { enabled: true, state: 'starting', version: '1.2.3' }]);
    assert.ok(during.ms < 2000 && hub.ms < 2000, `${during.ms} ${hub.ms}`);
    assert.deepEqual([busy.code, busy.stdout, busy.stderr.at(-1)], [1, undefined, 'operation-in-progress']);
    assert.deepEqual([hub.code, hub.stdout.state], [0, 'disabled']);
    // The control socket's shapes: {error} for a refusal, {value: status} for an answer.
    assert.deepEqual(invalid.answer, { error: 'invalid-command' });
    assert.deepEqual(raw.answer, { value: { enabled: true, state: 'starting', version: '1.2.3' } });
    assert.deepEqual([started.code, started.stdout.state], [0, 'running']);
    assert.ok(started.ms >= 3000, String(started.ms));
    assert.equal(after.stdout.state, 'running');
  });

test('tailscale restart runs the new current after an update and falls back to the previous version unless it settles within its readiness bound',
  async t => {
    const run = await hubRun(t, { tailscale: { versions: ['1.2.3', '1.2.4', '1.2.5', '1.2.6'], current: '1.2.3',
      remote: { enabled: true, hostname: 'polyforge' }, fixture: { '1.2.4': { crash: true }, '1.2.5': { backend: 'Starting' } } }, plan: [
      { do: 'start' }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 },
      { do: 'write', path: 'tailscale/current', value: '1.2.4\n' }, { do: 'cli', args: ['tailscale', 'restart'] },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'read', path: 'tailscale/current' },
      { do: 'write', path: 'tailscale/current', value: '1.2.5\n' }, { do: 'cli', args: ['tailscale', 'restart'] },
      { do: 'cli', args: ['tailscale', 'status'] }, { do: 'read', path: 'tailscale/current' },
      { do: 'write', path: 'tailscale/current', value: '1.2.6\n' }, { do: 'cli', args: ['tailscale', 'restart'] },
      { do: 'cli', args: ['tailscale', 'stop'] },
      { do: 'write', path: 'tailscale/current', value: '1.2.3\n' }, { do: 'cli', args: ['tailscale', 'restart'] }, { do: 'stop' },
    ] });
    const [first, crashed, back1, current1, stuck, back2, current2, updated, stopped, off] = run.out;
    assert.deepEqual(first.status, { enabled: true, state: 'running', hostname: 'polyforge', version: '1.2.3' }, run.diagnostics);
    // A version that crashes at once.
    assert.deepEqual([crashed.code, crashed.stdout, crashed.stderr.at(-1)], [1, undefined, 'tailscale-update-failed']);
    assert.deepEqual([back1.stdout.state, back1.stdout.version, current1.value], ['running', '1.2.3', '1.2.3\n']);
    // A version whose daemon never settles (BackendState Starting) is given the readiness bound.
    assert.deepEqual([stuck.code, stuck.stderr.at(-1)], [1, 'tailscale-update-failed']);
    assert.ok(stuck.ms >= testReadyMs && stuck.ms < testReadyMs + 25_000, String(stuck.ms));
    assert.deepEqual([back2.stdout.state, back2.stdout.version, current2.value], ['running', '1.2.3', '1.2.3\n']);
    assert.deepEqual([updated.code, updated.stdout], [0, { enabled: true, state: 'running', hostname: 'polyforge', version: '1.2.6' }]);
    assert.deepEqual([stopped.code, stopped.stdout.state], [0, 'stopped']);
    // Off, a restart starts nothing: it reports the version current names.
    assert.deepEqual([off.code, off.stdout], [0, { enabled: false, state: 'stopped', hostname: 'polyforge', version: '1.2.3' }]);
    assert.deepEqual(tsEvents(run, 'start'), ['1.2.3', '1.2.4', '1.2.3', '1.2.5', '1.2.3', '1.2.6']);
    assert.equal(run.diagnostics.match(/launcher tailscale-update-rolled-back/g).length, 2);
    // Every version stays on disk: pruning is the installer's.
    assert.deepEqual((await readdir(join(run.ts, 'bin'))).sort(), ['1.2.3', '1.2.4', '1.2.5', '1.2.6']);
  });

// ---- Remote access across a switch: tailscaled stops with the old release and starts with the next ----

for (const healthy of [true, false]) {
  test(`tailscaled stops for a Bundle upgrade that ${healthy ? 'commits' : 'rolls back'} and runs again under the release that serves next`,
    async t => {
      const run = await hubRun(t, { nextHealthy: healthy, tailscale: { versions: ['1.2.3'], current: '1.2.3',
        remote: { enabled: true } }, plan: [
        { do: 'start' }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 }, { do: 'pids' },
        { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'until', what: 'tailscale', state: 'running', ms: 15_000 },
        { do: 'pids' }, { do: 'backend' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'stop' },
      ] });
      const [first, before, upgrade, rerun, after, backend, status] = run.out;
      assert.equal(first.status.state, 'running', run.diagnostics);
      assert.deepEqual(upgrade.stdout, healthy ? { status: 'upgraded', version: '0.3.0-dev.3' }
        : { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' });
      assert.equal(run.selection.current.version, healthy ? '0.3.0-dev.3' : '0.3.0-dev.2');
      // One process at a time, a new one after the switch, on the same state and socket.
      assert.equal(before.pids.length, 1);
      assert.equal(rerun.status.state, 'running');
      assert.equal(after.pids.length, 1);
      assert.notDeepEqual(after.pids, before.pids);
      assert.equal(backend.state, 'NeedsLogin');
      assert.deepEqual(status.stdout, { enabled: true, state: 'running', version: '1.2.3' });
      // dev.3 healthy: the old release, then the candidate. Rolled back: the old one, the candidate, the old one again.
      const runs = healthy ? 2 : 3;
      assert.deepEqual([tsEvents(run, 'start').length, tsEvents(run, 'term').length], [runs, runs]);
    });
}

// Optional: PF_TEST_TAILSCALE_DIR names a directory holding the real `tailscale` and `tailscaled` (the official
// static tarball). The same component, unchanged, in userspace networking without login.
const realTailscale = process.env.PF_TEST_TAILSCALE_DIR;
test('the real tailscaled runs as the fourth component and starts again under the release a switch brings', {
  skip: !realTailscale && 'set PF_TEST_TAILSCALE_DIR to run the real binaries',
}, async t => {
  const version = execFileSync(join(realTailscale, 'tailscale'), ['version'], { encoding: 'utf8' }).split('\n')[0].trim();
  const run = await hubRun(t, { tailscale: { versions: [version], current: version, real: realTailscale }, plan: [
    { do: 'start' }, { do: 'cli', args: ['tailscale', 'status'] }, { do: 'cli', args: ['tailscale', 'start', 'polyforge-test'] },
    { do: 'backend' }, { do: 'ls' }, { do: 'pids' },
    { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'until', what: 'tailscale', state: 'running', ms: 20_000 }, { do: 'pids' },
    { do: 'kill-ts' }, { do: 'until', what: 'tailscale', state: 'failed', ms: 3000 },
    { do: 'until', what: 'tailscale', state: 'running', ms: 20_000 }, { do: 'backend' },
    { do: 'cli', args: ['tailscale', 'stop'] }, { do: 'pids' }, { do: 'cli', args: ['tailscale', 'restart'] },
    { do: 'cli', args: ['tailscale', 'start'] }, { do: 'backend' }, { do: 'stop' },
  ] });
  for (const step of run.out) t.diagnostic(JSON.stringify(step));
  const [disabled, started, backend, listing, before, upgrade, rerun, after, failed, back, backend2, stopped, none, off, again,
    backend3] = run.out;
  assert.deepEqual(disabled.stdout, { enabled: false, state: 'disabled', version }, run.diagnostics);
  assert.deepEqual(started.stdout, { enabled: true, state: 'running', hostname: 'polyforge-test', version });
  assert.deepEqual([backend.state, backend2.state, backend3.state], ['NeedsLogin', 'NeedsLogin', 'NeedsLogin']);
  assert.deepEqual(listing.entries.find(entry => entry.name === 'tailscaled.sock')?.type, 'socket');
  assert.deepEqual(listing.entries.find(entry => entry.name === 'state'), { name: 'state', type: 'dir', mode: '700' });
  assert.deepEqual(upgrade.stdout, { status: 'upgraded', version: '0.3.0-dev.3' });
  // A switch stops tailscaled with the old release; the new release starts it again on the same state.
  assert.equal(before.pids.length, 1);
  assert.equal(rerun.status.state, 'running');
  assert.equal(after.pids.length, 1);
  assert.notDeepEqual(after.pids, before.pids);
  assert.deepEqual([failed.status.state, failed.status.reason], ['failed', 'tailscale-start-failed']);
  assert.equal(back.status.state, 'running');
  assert.deepEqual([stopped.stdout.state, none.pids, off.stdout.state, again.stdout.state], ['stopped', [], 'stopped', 'running']);
  // Its log configuration stays in its state directory (TS_LOGS_DIR), nothing under HOME or /var/lib.
  assert.ok((await readdir(join(run.ts, 'state'))).includes('tailscaled.log.conf'));
  assert.match(await readFile(join(run.ts, 'tailscaled.log'), 'utf8'), /--no-logs-no-support/);
});
