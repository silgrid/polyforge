import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot, runPf } from '../verbs-step/station.ts';
import { deadSocketPath } from '../isolation.ts';

test('the doctor verb doc shows --json before the verb', () => {
  const p = 'skills/polyforge/verbs/doctor.md';
  const b = readFileSync(join(repoRoot, p), 'utf8');
  b.split('\n').forEach((line, i) => {
    assert.ok(!(line.includes('pf workflows') && line.includes('[--json]')), `${p}:${i + 1} shows --json after the verb: ${line}`);
  });
  assert.ok(b.includes('pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]'), `${p} lacks the usable form`);
});

test('the lane authoring skill directs validation of the editable header and briefs', () => {
  const skill = readFileSync(join(repoRoot, 'skills/lane-authoring/SKILL.md'), 'utf8');
  for (const key of ['pf workflows validate', 'LANE.md', 'brief', 'access', 'back', 'owes']) assert.ok(skill.includes(key), key);
});

test('no station: a lane named by name is refused without release fallback', async () => {
  const r = await runPf(['workflows', 'show', 'develop'], { PF_DAEMON_SOCKET: deadSocketPath() });
  assert.deepEqual(r, { code: 1, stdout: '', stderr: "pf: workflows show: no lane set — the station does not answer or names no workflows dir; start the station (the host's service manager runs it)\n" });
});
