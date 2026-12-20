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

export async function renameLane(lanes: Lanes, from: string, to: string, files: LaneFiles, options: { ifHash: string }) {
  const source = await lanes.read(from);
  if (source.builtin || source.readonly) throw new LaneError('lane-readonly', `built-in lane ${from} is read-only; clone it under another name`);
  if (source.hash !== options.ifHash) throw new LaneError('lane-conflict', `lane ${from} changed since it was read; refresh and retry`);
  if (await findLane(lanes, to)) throw new LaneError('lane-conflict', `target lane ${to} already exists or conflicts with a package seed`);
  try { return await saveLane(lanes, from, files, source); } catch (err) { if (err instanceof LaneError && err.code === 'lane-name-conflict') throw new LaneError('lane-conflict', err.message, { cause: err }); throw err; }
}
