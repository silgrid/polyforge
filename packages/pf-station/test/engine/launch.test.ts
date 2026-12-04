// launch (polyforge#286 dev.29 E6, F15/F20): the engine host's flag vocabulary is R0's (test/engine_host_test.go:30-37)
// plus the rest of Go's DefineDaemonFlags, parsed with Go flag syntax; durations are Go duration strings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EngineUsageError, defaultLaunch, parseEngineArgs, parseGoDuration } from '../../src/engine/launch.ts';

const T = { timeout: 5_000 };

test('the R0 vocabulary parses into the launch (every flag a launcher passes)', T, () => {
  const l = parseEngineArgs([
    '--socket', '/s/daemon.sock', '--server', 'http://127.0.0.1:9', '--api-key=k1', '--machine-id', 'm-a',
    '--data-dir', '/d', '--workflows-dir', '/w', '--pi-bin', '/b/fakepi', '--claude-bin', '/b/claude', '--config', '/c/cli.toml',
    '--git-remote-base', 'file:///g', '--auto', '--silence-window', '2s', '--tool-window', '3s', '--step-timeout', '1h30m',
    '--stall-window=-1s', '--model-error-grace', '500ms',
  ]);
  assert.equal(l.socket, '/s/daemon.sock');
  assert.equal(l.server, 'http://127.0.0.1:9');
  assert.equal(l.apiKey, 'k1');
  assert.equal(l.machineId, 'm-a');
  assert.equal(l.dataDir, '/d');
  assert.equal(l.workflowsDir, '/w');
  assert.equal(l.piBin, '/b/fakepi');
  assert.equal(l.claudeBin, '/b/claude');
  assert.equal(l.config, '/c/cli.toml');
  assert.equal(l.gitRemoteBase, 'file:///g');
  assert.equal(l.auto, true);
  assert.equal(l.silenceWindowMs, 2000);
  assert.equal(l.toolWindowMs, 3000);
  assert.equal(l.stepTimeoutMs, 90 * 60_000);
  assert.equal(l.stallWindowMs, -1000);
  assert.equal(l.modelErrorGraceMs, 500);
  assert.equal(l.heartbeatEveryMs, 60_000);
  assert.deepEqual([...l.set].sort(), ['api-key', 'auto', 'claude-bin', 'config', 'data-dir', 'git-remote-base', 'machine-id', 'model-error-grace',
    'pi-bin', 'server', 'silence-window', 'socket', 'stall-window', 'step-timeout', 'tool-window', 'workflows-dir'].sort());
});

test('Go flag syntax: single dash, =value, bool forms, ints, last wins', T, () => {
  const l = parseEngineArgs(['-auto=false', '-max-concurrent-jobs', '0x3', '--recall-topk=7', '-socket=a', '--socket', 'b', '--heartbeat-every', '0']);
  assert.equal(l.auto, false);
  assert.equal(l.maxConcurrentJobs, 3);
  assert.equal(l.recallTopK, 7);
  assert.equal(l.socket, 'b');
  assert.equal(l.heartbeatEveryMs, 0);
  assert.equal(parseEngineArgs([]).auto, null);
  assert.equal(parseEngineArgs(['--']).set.size, 0);
  assert.throws(() => parseEngineArgs(['--', 'after-terminator']), /unexpected arguments/);
});

test('refusals: unknown flag, missing value, bad duration, bad bool, positional', T, () => {
  for (const argv of [['--nope'], ['--socket'], ['--step-timeout', '10'], ['--auto=maybe'], ['stray'], ['--max-concurrent-jobs', 'x'], ['---x']]) {
    assert.throws(() => parseEngineArgs(argv), EngineUsageError, argv.join(' '));
  }
  assert.throws(() => parseEngineArgs(['--workspace', '/w']), /flag provided but not defined: -workspace/);
});

test('Go durations', T, () => {
  assert.equal(parseGoDuration('0'), 0);
  assert.equal(parseGoDuration('1h2m3s'), 3_723_000);
  assert.equal(parseGoDuration('1.5s'), 1500);
  assert.equal(parseGoDuration('250us'), 0.25);
  assert.equal(parseGoDuration('-90m'), -5_400_000);
  for (const bad of ['', '1', 'h', '1x', '1.s.', '--1s']) assert.throws(() => parseGoDuration(bad), EngineUsageError, bad);
});

test('the default launch', T, () => {
  const l = defaultLaunch();
  assert.equal(l.socket, '');
  assert.equal(l.auto, null);
  assert.equal(l.heartbeatEveryMs, 60_000);
  assert.equal(l.set.size, 0);
});
