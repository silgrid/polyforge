import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeStation, runPf } from './station.ts';

for (const token of ['', 'pfst_0123456789abcdef'] as const) {
  test(`step handoff sends the exact body on the tool route (${token ? 'with' : 'without'} dispatch token)`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), 'handoff-cwd-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const st = await fakeStation(() => ({ body: '{"status":"done"}' }));
    t.after(() => st.close());
    writeFileSync(join(cwd, 'handoff.md'), '## 结论\n\n通过\n');
    const env = { PF_WI_ID: 'wi_st', PF_DAEMON_ID: 'm-test', PF_DAEMON_SOCKET: st.sock, PF_STEP_TOKEN: token };
    const r = await runPf(['step', 'handoff', '--status', 'done', '--body', '@handoff.md'], env, { cwd });
    assert.deepEqual(r, { code: 0, stdout: '{"status":"done"}\n', stderr: '' });
    assert.equal(st.seen.length, 1);
    const got = st.seen[0]!;
    assert.equal(got.method, 'POST');
    assert.equal(got.url, '/step/handoff');
    assert.equal(got.body, '{"body":"## 结论\\n\\n通过\\n","status":"done"}');
    assert.equal(got.headers['content-type'], 'application/json');
    assert.equal(got.headers['x-pf-profile'], undefined);
    assert.equal(got.headers.authorization, token ? `Bearer ${token}` : undefined);
  });
}
