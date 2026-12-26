// A HOME and a host state directory of the test's own, with a ~/.claude to fill.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { later } from '../../../../test/fixtures/teardown.ts';

export function claudeHome(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pf-claude-home-'));
  const home = join(root, 'home'), state = join(root, 'state'), claude = join(home, '.claude');
  mkdirSync(claude, { recursive: true });
  const before = process.env.HOME;
  process.env.HOME = home;
  later(t, () => {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, home, state, claude, settings: (value: unknown) => writeFileSync(join(claude, 'settings.json'), JSON.stringify(value)) };
}

/** What 设置 › Harness saves of a gateway. */
export const gatewaySettings = (name = '公司网关', key = 'fixture-gateway-key') => ({
  env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com', ANTHROPIC_AUTH_TOKEN: key },
  polyforgeConnection: { name, address: 'https://gateway.example.com' },
});
