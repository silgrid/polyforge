#!/usr/bin/env node
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

// Every command is one account's own, on its login alone, but for the status of the configuration as it is.
const args = process.argv.slice(2);
const opcode = args.at(-1);
const own = args[0] === '--settings';
assert.deepEqual(args.slice(own ? 2 : 0), ['auth', opcode]);
if (own) assert.equal(JSON.parse(args[1]).env.ANTHROPIC_AUTH_TOKEN, '');
assert.ok(own || opcode === 'status');
assert.equal(process.env.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG, undefined);
assert.equal(process.env.PF_STATION_PASSWORD, undefined);
assert.equal(process.env.PI_WEB_PASSWORD, undefined);
assert.equal(process.env.CLAUDECODE, undefined);
const mode = process.env.PF_CLAUDE_ACCOUNT_FIXTURE_MODE;

if (opcode === 'status') {
  const signedOut = mode === 'signed-out';
  if (mode === 'invalid-status') process.stdout.write('bad response fixture-secret');
  else if (mode === 'large-status') process.stdout.write('fixture-secret'.repeat(8000));
  else process.stdout.write(JSON.stringify({
    loggedIn: !signedOut,
    authMethod: signedOut ? 'none' : mode === 'secret-method' ? 'fixture-secret' : 'oauth_token',
    apiKey: 'fixture-secret',
  }));
  process.exitCode = signedOut ? 1 : 0;
} else {
  assert.equal(opcode, 'login');
  assert.equal(process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, undefined);
  assert.equal(process.env.BROWSER, '/bin/false');
  assert.ok(process.stdin.isTTY && process.stdout.isTTY);
  writeFileSync(process.env.PF_CLAUDE_ACCOUNT_FIXTURE_PID, String(process.pid));
  const input = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const link = 'https://claude.com/cai/oauth/authorize?code=true&response_type=code&state=fixture-state&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';
  process.stdout.write(`Bearer fixture-secret\n${link}&access_token=fixture-secret\n${link.replace('claude.com/', 'not-claude.test/')}\n`);
  if (mode === 'flood') process.stdout.write('fixture-secret'.repeat(10_000));
  else {
    process.stdout.write(`Visit: \x1b]8;;${link}\x1b\\${link.slice(0, 60)}`);
    setTimeout(() => process.stdout.write(`${link.slice(60)}\x1b]8;;\x1b\\\nPaste code here if prompted > `), 20);
  }
  input.on('line', line => {
    if (!line) return;
    process.stdout.write(`fixture-secret echoed ${line}\n`);
    if (line === 'fixture-code#fixture-state') setTimeout(() => process.exit(0), 40);
    else setTimeout(() => process.exit(1), 40);
  });
}
