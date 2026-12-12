// layout-taskscratch-async.test.ts — taskScratch runs on the engine side, where sync fs is not allowed (K0 F1
// coding rule 1; polyforge#286 dev.29 CDEDUP item 11): it answers a Promise and makes no sync fs call. Its Go
// semantics and errors stay pinned by layout-xval.test.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { taskScratch } from '../src/layout/index.ts';

const SYNC = ['lstatSync', 'statSync', 'mkdirSync', 'readdirSync', 'openSync', 'existsSync'] as const;

test('taskScratch: async, no sync fs call, the two dirs made', { timeout: 10_000 }, async () => {
  const ws = fs.mkdtempSync(join(tmpdir(), 'cdedup-tscr-'));
  const mod = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = new Map<string, (...a: unknown[]) => unknown>();
  const calls: string[] = [];
  try {
    for (const name of SYNC) {
      const orig = mod[name]!;
      saved.set(name, orig);
      mod[name] = function (this: unknown, ...a: unknown[]) {
        if (typeof a[0] === 'string' && a[0].startsWith(ws)) calls.push(`${name} ${a[0]}`);
        else if (Buffer.isBuffer(a[0]) && a[0].toString().startsWith(ws)) calls.push(`${name} ${a[0].toString()}`);
        return orig.apply(this, a);
      };
    }
    syncBuiltinESMExports();
    const p = taskScratch(ws, 'tk_1', 1_700_000_000_000_000_000n) as unknown;
    assert.ok(p instanceof Promise, 'taskScratch answers a Promise');
    const r = await (p as Promise<{ taskDir: string; rawDir: string }>);
    for (const [name, orig] of saved) mod[name] = orig;
    syncBuiltinESMExports();
    assert.deepEqual(calls, []);
    assert.equal(r.taskDir, join(ws, 'scratch', 'tasks', 'tk_1'));
    assert.ok(fs.statSync(r.taskDir).isDirectory() && fs.statSync(r.rawDir).isDirectory());
    assert.match(r.rawDir, /\/scratch\/raw\/2023-11-14-221320-tk_1-[0-9a-f]{8}$/);
  } finally {
    for (const [name, orig] of saved) mod[name] = orig;
    syncBuiltinESMExports();
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
