// handoff.test.ts — C6's red-green slice (TS-SPLIT §4): `pf step handoff`
// posts the same /step/call body to a fake station as the Go pf recorded
// (cli-unit golden TestStepHandoffPostsTheCall, run 1), byte for byte,
// with the step token as its Bearer and no Cell header.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeStation, golden, runPf } from './station.ts';

const recs = golden('TestStepHandoffPostsTheCall');
const call = recs.find((r) => r.kind === 'daemon' && r.run === 1)!;
const inv = recs.find((r) => r.kind === 'run' && r.run === 1)!;

for (const token of ['', 'pfst_0123456789abcdef'] as const) {
  test(`pf step handoff: the /step/call body equals the Go golden byte for byte (${token ? 'with' : 'without'} PF_STEP_TOKEN)`, { timeout: 15_000 }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'c6-cwd-'));
    const st = await fakeStation(() => ({ body: call.response! }));
    try {
      writeFileSync(join(cwd, 'handoff.md'), '## 结论\n\n通过\n');
      const argv = inv.argv!.map((a) => a.replaceAll('<tmp>/002', cwd));
      const env: Record<string, string> = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: st.sock };
      if (token) env.PF_STEP_TOKEN = token;
      const r = await runPf(argv, env, { cwd });
      assert.deepEqual(r, { code: 0, stdout: inv.stdout, stderr: '' });
      assert.equal(st.seen.length, 1);
      const got = st.seen[0]!;
      assert.equal(got.method, 'POST');
      assert.equal(got.url, '/step/call');
      assert.equal(got.body, call.body!.replaceAll('<tmp>/002', cwd));
      assert.equal(got.headers['content-type'], 'application/json');
      assert.equal(got.headers['x-pf-profile'], undefined);
      assert.equal(got.headers.authorization, token ? `Bearer ${token}` : undefined);
    } finally {
      await st.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
