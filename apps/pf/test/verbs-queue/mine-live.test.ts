import { contextWork } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff } from '@polyforge/host';
const workCalls = contextWork({ versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff });
// mine-live.test.ts — `pf queue --mine` (the queue op the CLI and the host
// service share) against real Go AIHubs (polyforge#286 dev.31 DASHV2): an
// AIHub of this tree filters by the key's user and echoes mine; an AIHub
// before the filter (dev.30, REL30) ignores it and echoes nothing, which the
// op refuses instead of returning every work item. Each AIHub runs on its own
// fresh temporary data directory, 127.0.0.1 only; nothing else is touched.
//
// Opt-in (it needs two prebuilt AIHub binaries):
//   PF_CLI_LIVE_AIHUB=<this tree's aihub> PF_CLI_LIVE_OLD_AIHUB=<a dev.30 aihub> \
//   unshare -n sh -c 'ip link set lo up && exec node --conditions=source --test test/verbs-queue/mine-live.test.ts'

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { httpHub } from '../../../../test/ts/http-hub.mts';
import type { OpContext } from '@polyforge/execution';
import { queue } from '@polyforge/workitem';

const NEW = process.env.PF_CLI_LIVE_AIHUB ?? '';
const OLD = process.env.PF_CLI_LIVE_OLD_AIHUB ?? '';

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as { port: number }).port;
  await new Promise((res) => srv.close(res));
  return port;
}

type Hub = { url: string; key: string; proc: ChildProcess };

async function startHub(bin: string, dir: string): Promise<Hub> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(bin, ['--data-dir', dir, '--listen', `127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: dir } });
  let log = '';
  proc.stderr!.on('data', (d) => (log += d));
  const keyPath = join(dir, 'bootstrap-admin.key');
  const deadline = Date.now() + 30_000;
  for (;;) {
    const key = existsSync(keyPath) ? readFileSync(keyPath, 'utf8').trim() : '';
    if (key) {
      try {
        await httpHub(url, key, { timeoutMs: 1000 }).me();
        return { url, key, proc };
      } catch {
        // not serving yet
      }
    }
    if (Date.now() > deadline || proc.exitCode !== null) {
      proc.kill('SIGKILL');
      throw new Error(`aihub did not come up:\n${log}`);
    }
    await new Promise((res) => setTimeout(res, 50));
  }
}

async function stopHub(h: Hub): Promise<void> {
  if (h.proc.exitCode !== null) return;
  const exited = new Promise((res) => h.proc.once('exit', res));
  h.proc.kill('SIGTERM');
  const t = setTimeout(() => h.proc.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(t);
}

const json = (raw: Uint8Array | null): Record<string, unknown> => JSON.parse(Buffer.from(raw ?? []).toString('utf8')) as Record<string, unknown>;

/** The queue op's context over one AIHub key (the station's engine is never asked by queue). */
function ctxOf(url: string, key: string): OpContext {
  return {
    hub: httpHub(url, key),
    engine: { async request() { throw new Error('queue asked the engine'); } },
    ...workCalls, profile: '', identity: { user: '', step: '', task: '' }, env: {}, cwd: '/', now: () => new Date(),
  };
}

/** A project p1 with two work items filed by the bootstrap admin and one by a second admin; answers that one's key. */
async function seed(h: Hub): Promise<{ other: string }> {
  const root = httpHub(h.url, h.key);
  await root.createProject({ name: 'p1' });
  for (const goal of ['root one', 'root two']) await root.createWorkItem({ project: 'p1', goal, bundle_name: 'develop' });
  const user = json(await root.createUser({ display_name: 'Wang', email: 'wang@example.invalid', role: 'admin' }));
  const minted = json(await root.createApiKey({ user_id: String(user.id), name: 'live' }));
  const other = String(minted.key ?? minted.plain ?? '');
  assert.ok(other, `no key in ${JSON.stringify(minted)}`);
  await httpHub(h.url, other).createWorkItem({ project: 'p1', goal: 'wang one', bundle_name: 'develop' });
  return { other };
}

const goals = (raw: Uint8Array | null) => ((json(raw).items as { goal: string }[] | null) ?? []).map((it) => it.goal).sort();

test('live: this tree\'s AIHub filters --mine by the key\'s user and echoes it; the op returns that page', { skip: !NEW && 'PF_CLI_LIVE_AIHUB=<aihub> runs it', timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-cli-mine-live-'));
  const h = await startHub(NEW, dir);
  try {
    const { other } = await seed(h);
    const root = ctxOf(h.url, h.key);
    assert.deepEqual(goals(await queue(root, { project: 'p1' })), ['root one', 'root two', 'wang one']);
    for (const mine of ['reported', 'any']) {
      const raw = await queue(root, { project: 'p1', mine });
      assert.equal(json(raw).mine, mine);
      assert.deepEqual(goals(raw), ['root one', 'root two'], mine);
      assert.deepEqual(goals(await queue(ctxOf(h.url, other), { readable: true, summary: true, mine })), ['wang one'], mine);
    }
    // nothing is assigned or on a machine yet: an empty page, still echoed
    for (const mine of ['assigned', 'ran']) {
      const raw = await queue(root, { readable: true, summary: true, mine });
      assert.equal(json(raw).mine, mine);
      assert.deepEqual(goals(raw), [], mine);
    }
  } finally {
    await stopHub(h);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('live: an AIHub before the filter (dev.30) answers every work item without the echo; the op refuses it', { skip: !OLD && 'PF_CLI_LIVE_OLD_AIHUB=<a dev.30 aihub> runs it', timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-cli-mine-live-old-'));
  const h = await startHub(OLD, dir);
  try {
    await seed(h);
    const root = ctxOf(h.url, h.key);
    // the old AIHub's own answer: every work item, no "mine"
    const plain = json(await root.hub.listWorkItemsFilteredRaw({ project: 'p1', mine: 'reported' }));
    assert.equal('mine' in plain, false);
    assert.equal((plain.items as unknown[]).length, 3);
    await assert.rejects(queue(root, { project: 'p1', mine: 'reported' }),
      /^Error: queue --mine: this AIHub does not filter the list by owner \(its answer does not echo mine=reported: the AIHub predates the filter\)/);
    await assert.rejects(queue(root, { readable: true, summary: true, mine: 'any' }), /^Error: queue --mine: this AIHub does not filter the list by owner/);
  } finally {
    await stopHub(h);
    rmSync(dir, { recursive: true, force: true });
  }
});
