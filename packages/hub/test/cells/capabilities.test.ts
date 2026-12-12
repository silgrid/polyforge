// capabilities.test.ts — the host's capabilities: a repository's declaration, each check run in its clone, a refused
// declaration said once.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HostCapabilities } from '../../src/cells/capabilities.ts';

const T = { timeout: 30_000 };

function tmp(): string {
  return mkdtempSync(join(tmpdir(), 'pf-caps-st-'));
}

test('host capabilities: a repository\'s declaration, each check run in its clone, a refused file said once', T, async () => {
  const root = tmp();
  try {
    const ws = join(root, 'ws');
    for (const [repo, body] of [
      ['app', '{"format":"pf-capabilities/1","capabilities":[{"id":"gui","label":"a display","check":"true"},{"id":"gpu","label":"a GPU","check":"exit 1"}]}'],
      ['lib', '{"format":"pf-capabilities/9","capabilities":[]}'],
    ] as const) {
      mkdirSync(join(ws, '.repo', repo, '.polyforge'), { recursive: true });
      writeFileSync(join(ws, '.repo', repo, '.polyforge', 'capabilities.json'), body);
    }
    const lines: string[] = [];
    const caps = new HostCapabilities({ PATH: process.env.PATH }, (l) => lines.push(l), () => Date.now());
    assert.equal(caps.facts(ws).have, null, 'nothing is known before the first round');
    await caps.refresh(ws);
    const f = caps.facts(ws);
    assert.deepEqual([...f.declared].sort(), ['gpu', 'gui']);
    assert.deepEqual([...(f.have ?? [])], ['gui']);
    assert.deepEqual(caps.all(), ['gui']);
    assert.equal(lines.filter((l) => l.includes('lib/.polyforge/capabilities.json is refused')).length, 1);
    await caps.refresh(ws);
    assert.equal(lines.length, 1, 'a refused declaration is said once');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
