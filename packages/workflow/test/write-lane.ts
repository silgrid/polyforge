import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LaneError, type workflow, type LaneFiles } from '../index.ts';
type Lanes = ReturnType<typeof workflow>['lanes'];
type LaneRow = Awaited<ReturnType<Lanes['read']>>;

async function findLane(lanes: Lanes, name: string): Promise<LaneRow | undefined> {
  return await lanes.read(name).catch((err: unknown) => { if (err instanceof LaneError && err.code === 'lane-not-found') return undefined; throw err; });
}

async function saveLane(lanes: Lanes, name: string, files: LaneFiles, existing: LaneRow | undefined) {
  const copy = await lanes.openCopy(existing ? { kind: 'edit', name } : { kind: 'new', name, summary: '' });
  try { for (const [path, content] of Object.entries(files)) await lanes.writeCopy(copy.id, { path, content }); return await lanes.saveCopy(copy.id); }
  catch (err) { if (!existing) await lanes.discardCopy(copy.id).catch(() => {}); throw err; }
}

export async function writeLane(lanes: Lanes, name: string, files: LaneFiles, options: { ifHash?: string } = {}) {
  const existing = await findLane(lanes, name);
  if (existing?.builtin || existing?.readonly) throw new LaneError('lane-readonly', `built-in lane ${name} is read-only; clone it under another name`);
  if (existing ? options.ifHash !== existing.hash : options.ifHash !== undefined) throw new LaneError('lane-conflict', existing ? `lane ${name} changed since it was read (expected ${options.ifHash ?? 'a hash'}, found ${existing.hash})` : `lane ${name} no longer exists; refresh before creating it`);
  try { return await saveLane(lanes, name, files, existing); } catch (err) { if (err instanceof LaneError && err.code === 'lane-name-conflict') throw new LaneError('lane-conflict', err.message, { cause: err }); throw err; }
}

export const laneCode = (code: string) => (err: unknown) => err instanceof LaneError && err.code === code;

export async function temp(t: { after(fn: () => unknown): void }, prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function laneFiles(name: string, shared = true, extra = ''): LaneFiles {
  const steps = [
    { id: 'work', run: 'session', brief: 'steps/work.md' },
    ...(shared ? [{ id: 'sync', run: 'tool:sync', brief: '_shared/steps/sync.md' }] : []),
  ];
  return {
    'LANE.md': `---\nformat: 1\nlane: ${name}\nsummary: lane ${name}\nsteps: ${JSON.stringify(steps)}\n---\nwork ${name}${extra}\n`,
    'steps/work.md': `do ${name}${extra}\n`,
    ...(shared ? { '_shared/steps/sync.md': `sync shared${extra}\n` } : {}),
  };
}

export async function writeFactoryLane(factory: string, name: string, shared = true, extra = '') {
  for (const [path, body] of Object.entries(laneFiles(name, shared, extra))) {
    const dest = join(factory, path.startsWith('_shared/') ? path : join(name, path));
    await mkdir(join(dest, '..'), { recursive: true });
    await writeFile(dest, body);
  }
}

export async function makeFactory(t: { after(fn: () => unknown): void }, names = ['alpha', 'beta']) {
  const factory = await temp(t, 'factory-');
  for (const name of names) await writeFactoryLane(factory, name);
  return factory;
}
