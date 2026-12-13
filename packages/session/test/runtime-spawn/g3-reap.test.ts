// Gate G3 (polyforge#286 dev.29 D1c; TS-SPLIT §4, A1 S5): kill -9 the station while its step runs. The step lives
// on (setsid; a quiet agent survives its parent), the station that comes back finds it through the spawn journal's
// (pid, started_at) — D1b's reapOrphans — and kills it; the token the orphan holds is dead (a new registry: tokens
// are memory-only, so a restart invalidates them all, Go's crash semantics).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reapOrphans } from '../../src/runtime/proc/index.ts';
import { TokenRegistry } from '../../../identity/src/index.ts';
import { alive, fakepiWrapper, killGroupAfter, procEnviron, tempDir, until, waitGone } from './helpers.ts';
import { gateCapsule } from './gates.ts';

const T = { timeout: 120_000 };
const host = fileURLToPath(new URL('./g3-host.ts', import.meta.url));

for (const binary of ['script', 'fakepi', 'fakeclaude']) test(`after kill -9 of the station, the journal reaps the ${binary} step and its old token resolves to nothing`, T, async (t) => {
  const wi = `wi_g3_${process.pid}`;
  const harness = binary === 'fakeclaude' ? 'claude' : 'pi';
  // Claude exits on idle EOF; hold a tool call open to leave a real orphan.
  const c = await gateCapsule(t, wi, { actions: [{ do: 'envelope', id: 'build',
    ...(harness === 'claude' ? { tool_hang: true } : { end_turn: true }) }] });
  const args = binary === 'script' ? [] : [await fakepiWrapper(await tempDir(t), c.plans, harness)];
  const data = await tempDir(t, 'D1c-g3-data-');
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: await tempDir(t) };
  delete env.NODE_ENV;
  const station = spawn(process.execPath, ['--conditions=source', host, c.dir, wi, data, harness, ...args], {
    env, stdio: ['ignore', 'pipe', 'inherit'], detached: true,
  });
  killGroupAfter(t, () => station.pid ?? 0);
  let out = '';
  station.stdout!.on('data', (b: Buffer) => { out += b.toString(); });
  await until('the station derived its step', () => /ready \d+\n/.test(out), 60_000);
  const agent = Number(/ready (\d+)/.exec(out)![1]);
  killGroupAfter(t, () => agent);
  // the token the agent holds (read the way any same-uid process could)
  const token = (await procEnviron(agent)).PF_STEP_TOKEN!;
  assert.match(token, /^pfst_/);
  const journal = (await readFile(join(c.dir, 'runtime-state', 'spawn-journal.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { pid: number; started_at: string });
  assert.equal(journal.length, 1);
  assert.equal(journal[0]!.pid, agent, 'the journal names the step by pid');
  assert.match(journal[0]!.started_at, /^\d{4}-\d\d-\d\dT/, 'and by its kernel birth');

  process.kill(station.pid!, 'SIGKILL');
  await waitGone(station.pid!);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(await alive(agent), 'the quiet step outlived the killed station (setsid)');

  // the station comes back: a fresh registry, the reap over the capsule's journal
  const restarted = new TokenRegistry();
  const lines: string[] = [];
  await reapOrphans({ wi, capsuleDir: c.dir, daemonID: 'm-g3', clearIndexLocks: null, boundMs: 5_000, log: (l) => void lines.push(l) });
  await waitGone(agent);
  assert.equal(restarted.resolve('Bearer ' + token), null, 'the orphan token resolves after the restart');
});
