// The environment of every workspace's test:unit (--import): what the host has must not reach the tests. The test
// runner loads it first and its test files inherit it; in them it changes nothing.
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';

// A step session's TMPDIR can be a short symlink to a long capsule path: the tests get a short real directory instead,
// because they compare their temporary paths with realpath and unix sockets have a path bound.
const { env } = process;
if (env.TMPDIR && lstatSync(env.TMPDIR, { throwIfNoEntry: false })?.isSymbolicLink()) {
  const tmp = env.TMPDIR = mkdtempSync('/tmp/pf-test-unit-');
  process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
}

// A step session's own Claude variables change what a test's Claude Code does.
for (const name of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE)/.test(name)) delete env[name];

// A station a test starts would otherwise run the account's own Pi, Claude Code and Antigravity, signed in as it is.
for (const name of ['PF_STATION_PI', 'PF_STATION_CLAUDE', 'PF_STATION_AGY']) env[name] ??= '/nonexistent/harness';
