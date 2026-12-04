// Shared fixtures of the D1c gate tests (polyforge#286 dev.29; TS-SPLIT §4: G6 real environ, G3 reap after kill -9,
// G2 precondition): a capsule with its runtime-state/ and a fakepi plan, the spawn-journal line the driver's adapter
// writes (D2b) — the (pid, started_at) identity and the session FILE name `spawn_token`, never the dispatch token —
// and a recursive scan for a secret.
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { mkdirp, tempDir } from './helpers.ts';

export interface GateCapsule {
  dir: string;
  wi: string;
  plans: string;
}

/** A capsule for fakepi: runtime-state/, session/, and the plan <plans>/<wi>.json. */
export async function gateCapsule(t: TestContext, wi: string, plan: object = { actions: [] }): Promise<GateCapsule> {
  const root = await tempDir(t, 'D1c-gate-');
  const dir = await mkdirp(join(root, 'capsules', 'polyforge-286'));
  await mkdirp(join(dir, 'runtime-state'));
  await mkdirp(join(dir, 'session'));
  const plans = await mkdirp(join(root, 'plans'));
  await writeFile(join(plans, `${wi}.json`), JSON.stringify(plan));
  return { dir, wi, plans };
}

/** The journal callback the driver's adapter binds (spawnjournal.go's line shape). */
export function journalTo(c: GateCapsule, step: string, spawnN: number, harness: string, harnessSession = '') {
  return async (pid: number, startedAt: string): Promise<void> => {
    const token = `fp${spawnN > 1 ? '#' + (spawnN - 1) : ''}`;
    const line = {
      at: new Date().toISOString(), work_item: c.wi, step_id: step, spawn_token: token, pid, started_at: startedAt,
      session_handle: 'fp', spawn_n: spawnN, resume: false, transcript: join(c.dir, 'session', `session-${token}.jsonl`),
      harness, ...(harnessSession ? { harness_session: harnessSession } : {}),
    };
    await mkdir(join(c.dir, 'runtime-state'), { recursive: true });
    await appendFile(join(c.dir, 'runtime-state', 'spawn-journal.jsonl'), JSON.stringify(line) + '\n');
  };
}

/** Every regular file under root (symlinks not followed) whose bytes contain needle. */
export async function filesContaining(root: string, needle: string): Promise<string[]> {
  const hits: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile() && (await readFile(p).catch(() => Buffer.alloc(0))).includes(needle)) hits.push(p);
    }
  };
  await walk(root);
  return hits;
}
