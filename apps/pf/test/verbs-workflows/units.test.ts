import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runPf } from '../verbs-step/station.ts';
import { deadSocketPath } from '../isolation.ts';

test('no station: a lane named by name is refused without release fallback', async () => {
  const r = await runPf(['workflows', 'show', 'develop'], { PF_DAEMON_SOCKET: deadSocketPath() });
  assert.deepEqual(r, { code: 1, stdout: '', stderr: "pf: workflows show: no lane set — the station does not answer or names no workflows dir; start the station (open the Polyforge app and connect to this host)\n" });
});
