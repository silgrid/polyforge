// A lane may not name a step "session": that is the current step a work item shows while a session holds it by
// hand (no lane runs), so a lane step of that name would be indistinguishable from it on the hub.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from '../src/workflow/load.ts';
import { ContractVersion, CodeStepID, SessionStepID } from '../src/workflow/contract.ts';

const T = { timeout: 30_000 };

function defects(ids: string[]): string[] {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-session-step-'));
  try {
    const dir = join(root, 'demo');
    mkdirSync(join(dir, 'steps'), { recursive: true });
    writeFileSync(join(dir, 'workflow.yaml'), `contract: ${ContractVersion}\nname: demo\ndescription: test lane demo\nsteps:\n${ids.map((id) => `  - id: ${id}\n`).join('')}`);
    for (const id of ids) writeFileSync(join(dir, 'steps', id + '.md'), `---\nname: ${id}\ndescription: test definition ${id}\n---\n\nRun ${id}.\n`);
    return load(dir).errors.map((e) => `${e.code} ${e.path}: ${e.message}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('a step named "session" is refused, any other name loads', T, () => {
  assert.equal(SessionStepID, 'session');
  const got = defects(['build', 'session']);
  assert.equal(got.length, 1, got.join('\n'));
  assert.match(got[0]!, new RegExp(`^${CodeStepID} steps\\[1\\]\\.id: "session" is reserved`));
  assert.deepEqual(defects(['build', 'sessions']), []);
});
