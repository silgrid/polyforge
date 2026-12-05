// carries: apps/workstation/launcher/container-engine.mjs, apps/workstation/launcher/supervise.mjs, apps/workstation/kiri/engine-gate.mjs
// Kiri, the fifth supervised component (polyforge#286 dev.31), end to end through stage 0's stand-in, this launcher
// and the image's real engine gate (test/driver.mjs starts it as root of a private namespace, bound over /run) with a
// fake kiri (test/fixtures.mjs): the switch and its persistence, crash restarts with backoff, the stop with the
// launcher and with a Bundle switch, and the hosts that cannot run it (no gate in the image, a gate not started).
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { skipHub } from './fixtures.mjs';
import { hubRun } from './hub-run.mjs';

const starts = run => run.engineEvents.filter(entry => entry.event === 'start').map(entry => entry.version);
const terms = run => run.engineEvents.filter(entry => entry.event === 'term').map(entry => entry.version);

test('the engine starts and stops through the gate, keeps its switch across launcher restarts and restarts with backoff after a crash',
  { skip: skipHub, timeout: 120_000 }, async t => {
    const run = await hubRun(t, { engine: { versions: ['0.3.0'], current: '0.3.0' }, plan: [
      { do: 'start' }, { do: 'containers', action: 'status' }, { do: 'containers', action: 'start' }, { do: 'engine-pids' },
      { do: 'containers', action: 'bogus' }, { do: 'stop' }, { do: 'engine-pids' },
      { do: 'start' }, { do: 'until-engine', state: 'running', ms: 15_000 },
      { do: 'kill-engine' }, { do: 'until-engine', state: 'failed', ms: 3000 }, { do: 'until-engine', state: 'running', ms: 20_000 },
      { do: 'containers', action: 'stop' }, { do: 'engine-pids' }, { do: 'stop' },
      { do: 'start' }, { do: 'containers', action: 'status' }, { do: 'stop' },
    ] });
    const [initial, started, pids, bogus, exit1, gone, booted, failed, back, stopped, none, exit2, kept, exit3] = run.out;
    assert.deepEqual(initial.answer, { value: { enabled: false, state: 'disabled', version: '0.3.0' } }, run.diagnostics);
    assert.deepEqual(started.answer, { value: { enabled: true, state: 'running', version: '0.3.0' } });
    assert.equal(pids.pids.length, 1);
    assert.deepEqual(bogus.answer, { error: 'invalid-command' });
    // A launcher stop ends the engine (its gate connection ends); the next launcher starts it again from engine.json.
    assert.deepEqual([exit1.exit, gone.pids, exit2.exit, exit3.exit], [0, [], 0, 0]);
    assert.equal(booted.status.state, 'running');
    assert.deepEqual([failed.status.state, failed.status.reason, failed.status.version], ['failed', 'engine-exited', '0.3.0']);
    assert.ok(failed.status.log.some(line => /launcher: kiri 0\.3\.0 exited \(SIGKILL\)/.test(line)), JSON.stringify(failed.status.log));
    assert.ok(failed.status.log.some(line => /fake kiri 0\.3\.0 starting/.test(line)), JSON.stringify(failed.status.log));
    assert.ok(back.status.state === 'running' && back.ms >= 3000, JSON.stringify(back));
    assert.deepEqual(stopped.answer, { value: { enabled: false, state: 'disabled', version: '0.3.0' } });
    assert.deepEqual(none.pids, []);
    // Off persists: the third launcher starts nothing.
    assert.deepEqual(kept.answer, { value: { enabled: false, state: 'disabled', version: '0.3.0' } });
    assert.deepEqual(starts(run), ['0.3.0', '0.3.0', '0.3.0']);
    assert.deepEqual(terms(run), ['0.3.0', '0.3.0']);
    assert.match(run.diagnostics, /launcher engine-exited\nlauncher engine-exited\n/);
    for (const start of run.engineEvents.filter(entry => entry.event === 'start')) {
      assert.deepEqual([start.args, start.home, start.socket], [['daemon'], join(run.containers, 'home'), join(run.root, 'gate/run/kiri/docker.sock')]);
      const fixed = ['HOME', 'KIRI_SOCKET', 'KIRI_SOCKET_GROUP', 'LANG', 'PATH'];
      const proxies = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'];
      assert.ok(fixed.every(key => start.env.includes(key)) && start.env.every(key => fixed.includes(key) || proxies.includes(key)),
        start.env.join(' '));
    }
    assert.deepEqual(JSON.parse(await readFile(join(run.containers, 'engine.json'), 'utf8')), { enabled: false });
    for (const [path, mode] of [['', 0o700], ['engine.json', 0o600], ['engine.log', 0o600], ['home', 0o700], ['lib', 0o700]]) {
      assert.equal((await stat(join(run.containers, path))).mode & 0o777, mode, path);
    }
  });

test('a host that cannot run the engine says why and keeps the switch; a version that is not installed is refused',
  { skip: skipHub, timeout: 120_000 }, async t => {
    const outdated = await hubRun(t, { engine: { versions: ['0.3.0'], current: '0.3.0', enabled: true, gate: 'absent' }, plan: [
      { do: 'start' }, { do: 'containers', action: 'status' }, { do: 'containers', action: 'start' }, { do: 'engine-pids' }, { do: 'stop' },
    ] });
    assert.deepEqual(outdated.out.slice(0, 3).map(step => step.answer), [
      { value: { enabled: true, state: 'unsupported', support: 'image-outdated', version: '0.3.0' } },
      { error: 'engine-image-outdated' }, undefined], outdated.diagnostics);
    assert.deepEqual(outdated.out[2].pids, []);
    assert.match(outdated.diagnostics, /launcher engine-image-outdated\n/);
    const unprivileged = await hubRun(t, { engine: { versions: ['0.3.0'], current: '0.3.0', enabled: true, gate: 'stopped' }, plan: [
      { do: 'start' }, { do: 'containers', action: 'status' }, { do: 'containers', action: 'start' }, { do: 'stop' },
    ] });
    assert.deepEqual(unprivileged.out.slice(0, 2).map(step => step.answer), [
      { value: { enabled: true, state: 'unsupported', support: 'not-privileged', version: '0.3.0' } }, { error: 'engine-not-privileged' }]);
    const missing = await hubRun(t, { engine: { versions: [] }, plan: [
      { do: 'start' }, { do: 'containers', action: 'status' }, { do: 'containers', action: 'start' },
      { do: 'write', path: 'containers/current', value: '9.9.9\n' }, { do: 'containers', action: 'start' }, { do: 'stop' },
    ] });
    assert.deepEqual(missing.out.slice(0, 3).map(step => step.answer), [{ value: { enabled: false, state: 'not-installed' } },
      { error: 'engine-not-installed' }, { error: 'engine-not-installed' }]);
    assert.deepEqual(starts(missing), []);
  });

test('a crash at start answers engine-start-failed and is retried with backoff; off, a restart changes nothing',
  { skip: skipHub, timeout: 120_000 }, async t => {
    const run = await hubRun(t, { engine: { versions: ['0.3.0', '0.4.0'], current: '0.3.0', fixture: { '0.3.0': { crash: true } } }, plan: [
      { do: 'start' }, { do: 'containers', action: 'start' }, { do: 'containers', action: 'status' },
      { do: 'until-engine', state: 'never', ms: 6000 }, { do: 'containers', action: 'stop' },
      { do: 'write', path: 'containers/current', value: '0.4.0\n' }, { do: 'containers', action: 'restart' },
      { do: 'containers', action: 'start' }, { do: 'containers', action: 'restart' }, { do: 'engine-pids' }, { do: 'stop' },
    ] });
    const [crashed, status, , stopped, restartOff, started, restarted, pids] = run.out;
    assert.deepEqual(crashed.answer, { error: 'engine-start-failed' }, run.diagnostics);
    assert.deepEqual([status.answer.value.state, status.answer.value.reason], ['failed', 'engine-start-failed']);
    assert.ok(status.answer.value.log.some(line => /did not start|exited/.test(line)), JSON.stringify(status.answer.value.log));
    assert.deepEqual(stopped.answer.value.state, 'disabled');
    // The backoff retry (5 s) ran once before the stop; off, nothing is retried and a restart changes nothing.
    assert.deepEqual(restartOff.answer, { value: { enabled: false, state: 'disabled', version: '0.4.0' } });
    assert.deepEqual(started.answer, { value: { enabled: true, state: 'running', version: '0.4.0' } });
    assert.deepEqual(restarted.answer, { value: { enabled: true, state: 'running', version: '0.4.0' } });
    assert.equal(pids.pids.length, 1);
    assert.deepEqual(starts(run), ['0.3.0', '0.3.0', '0.4.0', '0.4.0']);
    assert.deepEqual(terms(run), ['0.4.0', '0.4.0']);
  });

// Across a Bundle switch (tailscaled's rule, owner Q4): the engine stops with the old release and starts with the next.
for (const healthy of [true, false]) {
  test(`the engine stops for a Bundle upgrade that ${healthy ? 'commits' : 'rolls back'} and runs again under the release that serves next`,
    { skip: skipHub, timeout: 180_000 }, async t => {
      const run = await hubRun(t, { nextHealthy: healthy, engine: { versions: ['0.3.0'], current: '0.3.0', enabled: true }, plan: [
        { do: 'start' }, { do: 'until-engine', state: 'running', ms: 15_000 }, { do: 'engine-pids' },
        { do: 'cli', args: ['upgrade', '0.3.0-dev.3'] }, { do: 'until-engine', state: 'running', ms: 15_000 },
        { do: 'engine-pids' }, { do: 'stop' }, { do: 'engine-pids' },
      ] });
      const [first, before, upgrade, rerun, after, exit, gone] = run.out;
      assert.equal(first.status.state, 'running', run.diagnostics);
      assert.deepEqual(upgrade.stdout, healthy ? { status: 'upgraded', version: '0.3.0-dev.3' }
        : { status: 'rolled-back', version: '0.3.0-dev.2', reason: 'component-health-failed' });
      assert.equal(before.pids.length, 1);
      assert.equal(rerun.status.state, 'running');
      assert.equal(after.pids.length, 1);
      assert.notDeepEqual(after.pids, before.pids);
      assert.deepEqual([exit.exit, gone.pids], [0, []]);
      // dev.3 healthy: the old release, then the candidate. Rolled back: the old one, the candidate, the old one again.
      const runs = healthy ? 2 : 3;
      assert.deepEqual([starts(run).length, terms(run).length], [runs, runs]);
    });
}
