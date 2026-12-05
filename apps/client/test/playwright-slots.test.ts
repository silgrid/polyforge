// carries: apps/client/playwright.config.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const here = import.meta.dirname;

// playwright.config.ts gives each parallel worker a block of SLOT_PORTS ports: its fixture server on the first, a spec's
// own servers on fixed offsets from CLIENT_FIXTURE_PORT. An offset of SLOT_PORTS or more lands in the next worker's block
// and collides with that worker's server whenever both run at once.
test('every spec server on a fixed offset from the fixture port stays inside its worker\'s port block', { timeout: 10_000 }, () => {
  const block = Number(/^const SLOT_PORTS = (\d+);$/m.exec(readFileSync(join(here, '..', 'playwright.config.ts'), 'utf8'))?.[1]);
  assert.ok(block > 0, 'playwright.config.ts declares SLOT_PORTS');
  const offsets: [string, number][] = [];
  for (const name of readdirSync(here).sort()) {
    if (!/\.(ts|tsx|mjs)$/.test(name)) continue;
    for (const m of readFileSync(join(here, name), 'utf8').matchAll(/CLIENT_FIXTURE_PORT\b[^\n;]*?\)\s*\+\s*(\d+)/g)) {
      offsets.push([name, Number(m[1])]);
    }
  }
  assert.ok(offsets.length > 0, 'the specs with servers of their own (pwa-host, connection-offline, …) are found');
  assert.deepEqual(offsets.filter(([, offset]) => offset >= block), [], `offsets must be below SLOT_PORTS (${block})`);
});
