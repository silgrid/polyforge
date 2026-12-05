// capsulefix.ts — the capsule-retention fixtures the retention and
// rebuildables tests share (polyforge#286 dev.29 C8; Go:
// doctor_gitdirs_test.go newGitDirsFixture/liveCapsule/assertExist/
// assertSlimmed/workItemReads, doctor_workspace_test.go touch).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deadSocket, doctorJSON, fakeStation, find, machine, type Seen, type Temps } from './helpers.ts';

export const OLD = new Date(Date.now() - 30 * 24 * 3600 * 1000);

/** Every path under root (root included), deepest first. */
export function walk(root: string): string[] {
  const out: string[] = [];
  const rec = (p: string) => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = readdirSync(p, { withFileTypes: true });
    } catch {
      ents = [];
    }
    for (const e of ents) {
      const c = join(p, e.name);
      if (e.isDirectory()) rec(c);
      out.push(c);
    }
  };
  rec(root);
  out.push(root);
  return out;
}
export const age = (root: string, at = OLD) => {
  for (const p of walk(root)) utimesSync(p, at, at);
};
export function touch(p: string, at = OLD) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, 'x');
  utimesSync(p, at, at);
}

/** Go newGitDirsFixture. */
export async function fixture(t: Temps, daemonUp: boolean) {
  const states: Record<string, string> = {
    wi_done: 'wrapped', wi_fresh: 'failed', wi_active: 'running', wi_job: 'canceled', wi_queued: 'queued', wi_blocked: 'blocked', wi_paused: 'paused', wi_gone: 'canceled',
  };
  const unlisted = new Set<string>();
  let socket = deadSocket(t);
  let seen: Seen[] = [];
  if (daemonUp) {
    const st = await fakeStation(t, {
      status: () => '{"machine_id":"m-g","jobs":[{"work_item_id":"wi_job","status":"running"}],"queue":{}}',
      hub: ({ path, query }) => {
        if (path === '/api/v1/work-items') {
          const items = query.get('project') === 'polyforge' ? Object.entries(states).filter(([id]) => !unlisted.has(id)).map(([id, s]) => `{"id":"${id}","status":"${s}"}`) : [];
          return { body: `{"items":[${items.join(',')}],"total":${items.length}}` };
        }
        const m = /^\/api\/v1\/work-items\/(.+)$/.exec(path);
        if (m) {
          const s = states[m[1]!];
          return s ? { body: `{"id":"${m[1]}","status":"${s}"}` } : { status: 404, body: '{"code":"CORE-404","detail":"no such work item"}' };
        }
        if (path.endsWith('/ready-queue')) return { body: '{"project":"polyforge","items":[],"running":[],"paused":[]}' };
        return { body: '{}' };
      },
    });
    socket = st.socket;
    seen = st.seen;
  }
  const m = machine(t, socket, ['polyforge']);
  const ws = m.ws.polyforge!;
  const gitRoot = join(m.env.POLYFORGE_DATA_DIR!, 'cells', 'default', 'git');
  const f = {
    env: m.env, ws, seen, unlisted,
    reclaim: join(gitRoot, 'wi_done.git'),
    retiredGit: join(gitRoot, 'wi_done.git.quarantined.abc'),
    retiredCap: join(ws, 'capsules', 'polyforge-1.quarantined.abc'),
    fresh: join(gitRoot, 'wi_fresh.git'),
    active: join(gitRoot, 'wi_active.git'),
    job: join(gitRoot, 'wi_job.git'),
    ghost: join(gitRoot, 'wi_ghost.git'),
    activeCap: join(ws, 'capsules', 'polyforge-2.quarantined.def'),
    askpass: join(gitRoot, 'askpass'),
  };
  for (const d of [f.reclaim, f.retiredGit, f.fresh, f.active, f.job, f.ghost, f.askpass]) touch(join(d, 'objects', 'blob'));
  touch(join(f.retiredCap, 'capsule.json'));
  writeFileSync(join(f.retiredCap, 'capsule.json'), '{"work_item_id":"wi_done"}');
  touch(join(f.retiredCap, 'artifacts', 'plan.md'));
  touch(join(f.retiredCap, 'runtime-state', 'execution.json'));
  touch(join(f.activeCap, 'capsule.json'));
  writeFileSync(join(f.activeCap, 'capsule.json'), '{"work_item_id":"wi_active"}');
  for (const root of [gitRoot, join(ws, 'capsules')]) for (const p of walk(root)) if (!p.startsWith(f.fresh)) utimesSync(p, OLD, OLD);
  return f;
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;

export const exists = (want: boolean, ...paths: string[]) => {
  for (const p of paths) assert.equal(existsSync(p), want, `${p} exists, want ${want}`);
};
export const assertSlimmed = (dir: string) => {
  assert.deepEqual(readdirSync(dir).sort(), ['artifacts', 'capsule.json']);
  exists(true, join(dir, 'artifacts', 'plan.md'));
};
export const retention = async (f: Fixture, ...args: string[]) => find((await doctorJSON(f.env, ...args)).doc, 'capsule retention');

/** Go liveCapsule: a live capsule of wi (full: every top-level entry a capsule carries). */
export function liveCapsule(f: Fixture, name: string, wi: string, full: boolean): string {
  const dir = join(dirname(f.retiredCap), name);
  touch(join(dir, 'artifacts', 'plan.md'));
  touch(join(dir, 'capsule.json'));
  writeFileSync(join(dir, 'capsule.json'), `{"work_item_id":"${wi}"}`);
  if (full) for (const p of ['.git', '.gitignore', 'repos/demo/README.md', 'runtime-state/execution.json', 'logs/step.log', 'session/transcript.jsonl', 'workflows/chore/workflow.yaml', 'sync/state.json']) touch(join(dir, p));
  age(dir);
  return dir;
}

/** Go workItemReads: the list reads and the per-id reads the hub saw. */
export function workItemReads(seen: Seen[]): { lists: number; ids: string[] } {
  let lists = 0;
  const ids: string[] = [];
  for (const s of seen) {
    if (s.path.startsWith('/aihub/api/v1/work-items?')) lists++;
    else if (s.path.startsWith('/aihub/api/v1/work-items/')) ids.push(s.path.slice('/aihub/api/v1/work-items/'.length));
  }
  return { lists, ids: ids.sort() };
}

