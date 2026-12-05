// The hand-off section header's access row (polyforge#286 dev.31 AUTH-STEP-RUN; workflow-design §7.5): a dispatch
// whose spawn-journal line records an access gets one row with the access in effect and what its harness did not
// enforce, in the header's language; a header without one is byte for byte what it was (stepcall-xval.test.ts holds
// those against the frozen Go oracle).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LangEN, LangZhCN, renderSection } from '../../src/stepcall/index.ts';

const T = { timeout: 5_000 };
const body = '### 结论\n\nx\n';
const access = { files: 'read-only', network: 'open', deny: ['push', 'cmd:docker push *'],
  degraded: [{ key: 'network', value: 'open', reason: 'step-pi-network-open' }] };

test('the access row: the access in effect and its degradations, in the header language; absent without a record', T, () => {
  const en = renderSection({ call: 1, step: 'review', round: 1, spawn: 1, status: 'done', language: LangEN, access }, body);
  assert.ok(en.includes('| Access | files read-only, network open, deny push, cmd:docker push *; not enforced: network open (step-pi-network-open) |'), en);
  const zh = renderSection({ call: 1, step: 'review', round: 1, spawn: 1, status: 'done', language: LangZhCN, access }, body);
  assert.ok(zh.includes('| 授权 | files read-only，network open，deny push、cmd:docker push *；未生效：network open（step-pi-network-open） |'), zh);
  const plain = renderSection({ call: 1, step: 'review', round: 1, spawn: 1, status: 'done', language: LangEN, access: { files: 'any', network: 'off' } }, body);
  assert.ok(plain.includes('| Access | files any, network off, deny none |'), plain);
  for (const h of [{}, { access: null }]) {
    const s = renderSection({ call: 1, step: 'review', round: 1, spawn: 1, status: 'done', language: LangEN, ...h }, body);
    assert.equal(s, renderSection({ call: 1, step: 'review', round: 1, spawn: 1, status: 'done', language: LangEN }, body));
    assert.ok(!s.includes('Access'));
  }
  // the row sits with the dispatch's facts: after the status and usage rows, before the evidence
  assert.ok(en.indexOf('| Access |') > en.indexOf('| Status |') && en.indexOf('| Access |') < en.indexOf('| Evidence |'));
});
