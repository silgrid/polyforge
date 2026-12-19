#!/usr/bin/env node
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const mode = process.env.PF_AGY_ACCOUNT_FIXTURE_MODE ?? '';
const state = process.env.PF_AGY_ACCOUNT_FIXTURE_STATE;
const record = (opcode, extra = {}) => {
  appendFileSync(process.env.PF_AGY_ACCOUNT_FIXTURE_LOG, `${JSON.stringify({
    opcode,
    force: process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
    update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
    home: process.env.HOME === process.env.PF_AGY_ACCOUNT_FIXTURE_HOME,
    password: process.env.PF_STATION_PASSWORD !== undefined,
    web: process.env.PI_WEB_PASSWORD !== undefined,
    claude: process.env.CLAUDECODE !== undefined,
    browser: process.env.BROWSER,
    term: process.env.TERM,
    ...extra,
  })}\n`);
};
const signedIn = () => existsSync(state);
const link = 'https://antigravity.google/oauth/authorize?response_type=code&client_id=fixture&redirect_uri=https%3A%2F%2Fantigravity.google%2Fcallback&state=fixture-state&code_challenge=fixture';

if (args.length === 2 && args[0] === 'login' && args[1] === '--status') {
  record('status');
  if (mode === 'status-stale') {
    const wasSigned = signedIn();
    setTimeout(() => {
      process.stdout.write(`fixture-secret ${wasSigned ? 'signed in' : 'signed out'}\n`);
      process.exit(wasSigned ? 0 : 1);
    }, 300);
    await new Promise(() => {});
  }
  if (mode === 'invalid-status') {
    process.stdout.write('fixture-secret\n');
    process.exit(2);
  }
  if (mode === 'large-status') {
    process.stdout.write('fixture-secret'.repeat(8000));
    process.exit(0);
  }
  if (!signedIn()) {
    process.stdout.write('fixture-secret signed out\n');
    process.exit(1);
  }
  process.stdout.write('fixture-secret signed in\n');
  process.exit(0);
}
if (args.length === 1 && args[0] === 'logout') {
  record('logout');
  if (mode === 'logout-slow') {
    setTimeout(() => {
      rmSync(state, { force: true });
      process.stdout.write('fixture-secret logged out\n');
      process.exit(0);
    }, 250);
    await new Promise(() => {});
  }
  if (mode === 'logout-fail') {
    process.stdout.write('fixture-secret\n');
    process.exit(1);
  }
  rmSync(state, { force: true });
  process.stdout.write('fixture-secret logged out\n');
  process.exit(0);
}
if (args.length !== 2 || args[0] !== 'login' || args[1] !== '--no-browser') {
  record('unexpected-args', { args });
  process.exit(64);
}
record('login');
if (mode === 'startup-fail') process.exit(1);
writeFileSync(process.env.PF_AGY_ACCOUNT_FIXTURE_PID, String(process.pid));
process.stdout.write(`Bearer fixture-secret\n${link}&access_token=fixture-secret\nhttps://evil.test/login\n`);
if (mode === 'flood') {
  process.stdout.write('fixture-secret'.repeat(10_000));
} else if (mode === 'split-url') {
  const cut = link.indexOf('&code_challenge');
  process.stdout.write(`Visit: ${link.slice(0, cut)}`);
  setTimeout(() => {
    process.stdout.write(`${link.slice(cut)}\nPaste authorization code > `);
  }, 20);
} else {
  process.stdout.write(`Visit: \x1b]8;;${link}\x1b\\${link.slice(0, 40)}`);
  setTimeout(() => {
    process.stdout.write(`${link.slice(40)}\x1b]8;;\x1b\\\nPaste authorization code > `);
  }, 20);
}
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  if (!line) return;
  process.stdout.write(`fixture-secret echoed ${line}\n`);
  if (line === 'fixture-code') {
    writeFileSync(state, 'signed-in\n');
    setTimeout(() => process.exit(0), 20);
  } else {
    setTimeout(() => process.exit(1), 20);
  }
});
