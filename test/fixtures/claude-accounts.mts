// A HOME and a host state directory of the test's own, whose Claude Code is claude-accounts-cli.mjs, with several accounts and a
// gateway to put in use as the settings page does.
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountAction, HarnessAccounts } from '@polyforge/contract';
import { claudeSignInEnv } from '@polyforge/contract/host';
import { accountProviders, createHarnessAccounts } from '@polyforge/session/service';
import { later } from './teardown.ts';

export type ClaudeRow = { event: 'start' | 'prompt' | 'closing' | 'exit'; kind: 'session' | 'step' | 'task' | 'probe'; signIn: string; pid: number;
  session?: string; resumed?: boolean; args?: string[]; configDir?: string | null; dialog?: string | null; text?: string };

export const gateway = 'token for https://gateway.example.com';

/** Keeps each timer of 20 minutes and more for the test to fire, which moves the clock to when it is due, or on at its word. */
export function handClock(t: TestContext) {
  const timer = globalThis.setTimeout, now = Date.now, long: { due: number; run(): void }[] = [];
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  t.mock.method(globalThis, 'setTimeout', ((run: (...args: unknown[]) => void, ms = 0, ...rest: unknown[]) => {
    if (ms < 20 * 60_000) return timer(run, ms, ...rest);
    long.push({ due: Date.now() + ms, run: () => run(...rest) });
    return timer(() => {}, 0);
  }) as never);
  return {
    pass(ms: number) { ahead += ms; },
    fire(due: number) {
      const found = long.findLast(entry => Math.abs(entry.due - due) < 5_000);
      if (!found) throw new Error(`No timer due at ${new Date(due).toISOString()}`);
      ahead += Math.max(0, due - Date.now());
      found.run();
    },
  };
}

/** `stateAt`: where the host keeps its state, under `root`. */
export function claudeAccounts(t: TestContext, stateAt = 'state') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-claude-accounts-')));
  const home = join(root, 'home'), state = join(root, stateAt), workspace = join(root, 'work'), binary = join(root, 'claude');
  const claude = join(home, '.claude'), settings = join(claude, 'settings.json');
  for (const dir of [claude, state, workspace]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  copyFileSync(new URL('./claude-accounts-cli.mjs', import.meta.url), `${binary}.mjs`);
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${binary}.mjs' "$@"\n`);
  chmodSync(binary, 0o700);
  writeFileSync(join(claude, '.credentials.json'), 'login of default');
  writeFileSync(join(home, '.claude.json'), '{"mcpServers":{"mine":{"command":"mine"}}}');
  // What 设置 › Harness saves of a gateway.
  const saved = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com', ANTHROPIC_AUTH_TOKEN: 'fixture-gateway-key' },
    polyforgeConnection: { name: '公司网关', address: 'https://gateway.example.com' } });
  writeFileSync(settings, saved);
  // A sign-in of the environment's would stand before the ones here.
  const before = ['HOME', ...claudeSignInEnv].map(name => [name, process.env[name]] as const);
  for (const [name] of before) delete process.env[name];
  process.env.HOME = home;
  later(t, () => {
    for (const [name, value] of before) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const accounts = createHarnessAccounts(accountProviders(() => binary, state), () => true);
  later(t, () => accounts.close());
  const act = (body: AccountAction) => accounts.act('claude', 'owner', body) as Promise<HarnessAccounts>;
  const log = join(home, 'claude.jsonl');
  const rows = (): ClaudeRow[] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  const dir = (id: string) => join(state, 'claude-accounts', id, '.claude');
  return {
    root, home, state, workspace, binary, dir, rows,
    /** Puts `id` in use. */
    use: (id: string) => act({ action: 'enable', account: id }),
    /** Adds an account and signs it in. */
    async add(name: string) {
      const { id } = (await act({ action: 'add', name })).accounts.at(-1)!;
      writeFileSync(join(dir(id), '.credentials.json'), `login of ${name}`);
      return id;
    },
    starts: () => rows().filter(row => row.event === 'start'),
    /** Each prompt with the sign-in it was sent on. */
    prompts: () => rows().filter(row => row.event === 'prompt').map(row => [row.text, row.signIn]),
    /** Makes the file the fixture waits for. */
    tell: (name: 'go' | 'bg-end' | 'slow' | 'gone') => writeFileSync(join(home, name), ''),
    /** The allowance of `signIn` is used up until `resetsAt` (ms, a whole second; none: a 429 that names no reset). */
    limit(signIn: string, resetsAt?: number) {
      if (resetsAt === undefined) rmSync(join(home, 'reset'), { force: true });
      else writeFileSync(join(home, 'reset'), String(resetsAt / 1000));
      writeFileSync(join(home, 'limit'), signIn);
    },
    /** There is allowance again. */
    lift: () => rmSync(join(home, 'limit')),
    until: async (what: string, met: () => boolean) => {
      for (const end = Date.now() + 20_000; !met(); await delay(5)) if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(rows())}`);
    },
    /** The gateway's settings are as they were saved. */
    settingsKept: () => readFileSync(settings, 'utf8') === saved,
    history: (session: string) => {
      const file = join(claude, 'projects', 'fixture', `${session}.jsonl`);
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { text: string; signIn: string }) : [];
    },
  };
}
