// carries: packages/session/src/harness/account/*.ts cmd/pf-pty/main_darwin.go
// The Mac login runs Claude in the Bundle's pf-pty; here a stand-in speaks its contract (internal/pty): size and program
// as arguments, one JSON frame per line on stdin, the program killed once stdin closes, the program's exit its own.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { SignInStatus } from '@polyforge/contract';
import { claudeLoginOnly } from '@polyforge/contract/host';
import { accountProviders, createHarnessAccounts } from '../src/harness/account/index.ts';

const link = 'https://claude.com/cai/oauth/authorize?code=true&response_type=code&state=fixture-state&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback';

/** Claude Code's account through the service every harness shares. */
function accountFor(ownerActive: (token: string) => boolean, claude: string, pty?: string) {
  const accounts = createHarnessAccounts(accountProviders(() => claude, '/nonexistent', pty), ownerActive);
  return {
    get: (owner: string, id: string) => accounts.signIn('claude', owner, id),
    action: (owner: string, body: Record<string, unknown>) => accounts.act('claude', owner, body) as Promise<SignInStatus>,
    close: () => accounts.close(),
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'pf-claude-account-mac-'));
  const claude = join(root, "claude ' $fixture");
  const pty = join(root, 'pf-pty');
  const pidFile = join(root, 'claude.pid');
  await writeFile(claude, `#!${process.execPath}
require('node:assert/strict').deepEqual(process.argv.slice(2), ['--settings', ${JSON.stringify(JSON.stringify(claudeLoginOnly))}, 'auth', 'login']);
if (!process.env.FIXTURE_PTY) process.exit(4);
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.stdout.write('\\x1b[1mVisit:\\x1b[0m ${link}\\r\\nPaste code: ');
require('node:readline').createInterface({ input: process.stdin }).once('line', code => process.exit(code === 'fixture-code' ? 0 : 3));
`, { mode: 0o700 });
  await writeFile(pty, `#!${process.execPath}
const [cols, rows, program, ...args] = process.argv.slice(2);
require('node:assert/strict').deepEqual([cols, rows], ['400', '50']);
const child = require('node:child_process').spawn(program, args, {
  stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, FIXTURE_PTY: '1' } });
let killed = false;
child.on('close', code => process.exit(killed ? 0 : code));
const read = require('node:readline').createInterface({ input: process.stdin });
read.on('line', line => {
  const { type, data } = JSON.parse(line);
  require('node:assert/strict').equal(type, 'input');
  child.stdin.write(Buffer.from(data, 'base64'));
});
read.on('close', () => { killed = true; child.kill('SIGKILL'); });
`, { mode: 0o700 });
  t.mock.property(process, 'platform', 'darwin');
  const account = accountFor(token => token === 'owner', claude, pty);
  t.after(async () => { await account.close(); await rm(root, { recursive: true, force: true }); });
  const until = async (what: string, met: (login: SignInStatus) => boolean, id: string) => {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; await delay(10)) {
      const login = account.get('owner', id);
      if (met(login)) return login;
    }
    assert.fail(`the login never got to: ${what}`);
  };
  const { id } = await account.action('owner', { action: 'start' });
  await until('its link', login => login.link === link && login.input === true, id);
  return { account, id, until, pid: async () => Number(await readFile(pidFile, 'utf8')) };
}

test('on a Mac the login shows the link pf-pty relays and sends the code as an input frame', { timeout: 60_000 }, async t => {
  const { account, id, until } = await fixture(t);
  await account.action('owner', { action: 'input', id, input: 'fixture-code' });
  assert.equal((await until('its end', login => login.state !== 'running', id)).state, 'done');
});

test('a refused code fails the login on a Mac', { timeout: 60_000 }, async t => {
  const { account, id, until } = await fixture(t);
  await account.action('owner', { action: 'input', id, input: 'wrong' });
  assert.equal((await until('its end', login => login.state !== 'running', id)).state, 'failed');
});

test('cancelling the login on a Mac ends Claude at once', { timeout: 60_000 }, async t => {
  const { account, id, pid } = await fixture(t);
  const claude = await pid();
  const started = Date.now();
  assert.equal((await account.action('owner', { action: 'cancel', id })).state, 'cancelled');
  assert.ok(Date.now() - started < 1_900, 'only the closed stdin ends it, not the SIGTERM that follows after 2 s');
  assert.throws(() => process.kill(claude, 0), { code: 'ESRCH' });
});

test('a Mac without the terminal helper says the login cannot start', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const account = accountFor(() => true, '/fixture/claude');
  await assert.rejects(account.action('owner', { action: 'start' }), { httpStatus: 503 });
});
