import { lstatSync, mkdtempSync, rmSync } from 'node:fs';

// A step session's TMPDIR can be a short symlink to a long path: the tests compare temporary paths with realpath, and
// unix sockets have a path bound.
const { env } = process;
if (env.TMPDIR && lstatSync(env.TMPDIR, { throwIfNoEntry: false })?.isSymbolicLink()) {
  const tmp = env.TMPDIR = mkdtempSync('/tmp/pf-test-unit-');
  process.on('exit', () => rmSync(tmp, { recursive: true, force: true }));
}

// A step session's own variables change what a test's Claude Code does, and make a test's host look like a step.
for (const name of Object.keys(env)) if (/^(ANTHROPIC|CLAUDE|PF_STEP(_(ACCESS|TOKEN|WORKSPACE_RULES))?$)/.test(name)) delete env[name];

// A station a test starts would otherwise run the account's own Pi, Claude Code, Antigravity and Codex, signed in as it is.
for (const name of ['PF_STATION_PI', 'PF_STATION_CLAUDE', 'PF_STATION_AGY', 'PF_STATION_CODEX']) env[name] ??= '/nonexistent/harness';
