import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AccountAction, HarnessAccounts, SignInAction } from '@polyforge/contract';
import { accountProviders, createHarnessAccounts } from '@polyforge/session/host';
import { later } from './teardown.ts';

export type AgyRow = { event: 'run' | 'new' | 'resume' | 'prompt' | 'exit'; signIn: string; pid: number;
  args?: string[]; step?: string | null; actor?: string | null; session?: string; text?: string };

export function agyAccounts(t: TestContext, stateAt = 'state') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-agy-accounts-')));
  const home = join(root, 'home'), state = join(root, stateAt), workspace = join(root, 'work'), binary = join(root, 'agy');
  const dir = (id: string) => join(home, '.gemini', id === 'default' ? 'antigravity-cli' : `polyforge-${id}`);
  const tokenFile = (id: string) => join(dir(id), 'antigravity-oauth-token');
  for (const path of [dir('default'), state, workspace]) mkdirSync(path, { recursive: true, mode: 0o700 });
  copyFileSync(new URL('./agy-accounts-cli.mjs', import.meta.url), `${binary}.mjs`);
  writeFileSync(binary, `#!/bin/sh\nexec '${process.execPath}' '${binary}.mjs' "$@"\n`);
  chmodSync(binary, 0o700);
  writeFileSync(tokenFile('default'), 'login of default');
  const before = process.env.HOME;
  process.env.HOME = home;
  later(t, () => {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const providers = accountProviders(() => binary, state);
  const accounts = createHarnessAccounts(providers, () => true);
  later(t, () => accounts.close());
  const act = (body: AccountAction | SignInAction) => accounts.act('antigravity', 'owner', body) as Promise<HarnessAccounts>;
  const log = join(home, 'agy.jsonl');
  const rows = (): AgyRow[] => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return {
    root, home, state, workspace, binary, dir, rows, act, accounts, quota: providers.antigravity.quota!,
    use: (id: string) => act({ action: 'enable', account: id }),
    async add(name: string) {
      const { id } = (await act({ action: 'add', name })).accounts.at(-1)!;
      writeFileSync(tokenFile(id), `login of ${name}`);
      return id;
    },
    commands: () => rows().flatMap(({ args }) => args && args.at(-1) !== '--status' ? [args] : []),
    prompts: () => rows().filter(row => row.event === 'prompt').map(row => [row.text, row.signIn]),
    tell: (name: 'go' | 'hold-new' | 'refuse') => writeFileSync(join(home, name), ''),
    until: async (what: string, met: () => boolean) => {
      for (const end = Date.now() + 20_000; !met(); await delay(5)) if (Date.now() > end) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(rows())}`);
    },
  };
}
