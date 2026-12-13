// compile-cache.test.ts — G7 for the step verb: a bin/pf built from this tree answers `pf step handoff` the same
// with and without NODE_COMPILE_CACHE (the station sets it, C0 §5). The recorded pf watch / pf step runs are replayed
// with the whole recording (test/kernel/golden.test.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeStation } from '../verbs-step/station.ts';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, '..', '..');

const dir = mkdtempSync(join(tmpdir(), 'c6-g7-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'pf');

test('the bin/pf step verb answers the same with and without NODE_COMPILE_CACHE', { timeout: 60_000 }, async () => {
  const b = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(b.status, 0, b.stderr);
  const cache = mkdtempSync(join(tmpdir(), 'c6-ncc-'));
  const handoff = '{"step":"build","round":1,"session":"s2","heads":{},"at":"2026-10-12T10:00:00Z","status":"done","header":{},"body":"body\\n"}';
  const st = await fakeStation(() => ({ body: handoff }));
  try {
    const cwd = mkdtempSync(join(tmpdir(), 'c6-ncc-cwd-'));
    writeFileSync(join(cwd, 'h.md'), 'body\n');
    const base = { PATH: process.env.PATH!, HOME: cwd, XDG_CONFIG_HOME: join(cwd, 'xdg'), PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm', PF_DAEMON_SOCKET: st.sock, PF_STEP_TOKEN: 'pfst_x' };
    // async: the fake station answers from this process's event loop
    const pfRun = (env: Record<string, string>): Promise<[number, string, string]> =>
      new Promise((ok) => {
        execFile(process.execPath, [bin, 'step', 'handoff', '--status', 'done', '--body', '@h.md'], { cwd, env, encoding: 'utf8', timeout: 20_000 }, (err, stdout, stderr) => {
          ok([err ? ((err as { code?: number }).code ?? -1) : 0, stdout, stderr]);
        });
      });
    for (const ncc of [undefined, cache, cache]) {
      const env: Record<string, string> = { ...base };
      if (ncc) env.NODE_COMPILE_CACHE = ncc;
      assert.deepEqual(await pfRun(env), [0, handoff + '\n', '']);
    }
    assert.ok(readdirSync(cache).length > 0, 'the compile cache was written');
    assert.deepEqual(new Set(st.seen.map((s) => s.body)).size, 1);
    assert.equal(st.seen.length, 3);
    for (const req of st.seen) {
      assert.equal(req.url, '/step/handoff');
      assert.equal(req.body, '{"body":"body\\n","status":"done"}');
      assert.equal(req.headers.authorization, 'Bearer pfst_x');
    }
    rmSync(cwd, { recursive: true, force: true });
  } finally {
    await st.close();
    rmSync(cache, { recursive: true, force: true });
  }
});
