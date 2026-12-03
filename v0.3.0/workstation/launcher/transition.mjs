// Stage 1's side of the state files under <c>/ (boot/CONTRACT.md §I1.4–§I1.6): selection.json and boot-state.json are
// read only; transition.json is created in phase `requested` (the only phase stage 1 writes) and deleted once its
// business cleanup is done, by the release the phase names (§I1.5 write-permission table).
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Failure, release, syncPath, uuidPattern } from './common.mjs';

export const kinds = ['upgrade', 'seed', 'revert', 'fallback'];
export const phases = ['requested', 'trial', 'committed', 'rolled-back', 'rejected'];

function readLimited(path, limit) {
  const raw = readFileSync(path);
  if (raw.length > limit) throw new Error('too large');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
}

/** selection.json ({current, previous, pending}); throws selection-invalid, or the ENOENT error when absent. */
export function readSelection(location) {
  let item;
  try { item = readLimited(location.selection, 4096); }
  catch (error) { if (error.code === 'ENOENT') throw error; throw new Failure('selection-invalid'); }
  if (!release(item?.current) || item.previous !== null && !release(item.previous) ||
      item.pending !== null && !release(item.pending)) throw new Failure('selection-invalid');
  return item;
}

/** boot-state.json, or undefined when absent or unreadable (stage 0 writes it; §I1.6). */
export function readBootState(location) {
  try { return readLimited(location.bootState, 64 * 1024); } catch { return undefined; }
}

export function validTransition(t) {
  return !!t && typeof t === 'object' && t.schema === 1 && typeof t.id === 'string' && uuidPattern.test(t.id) &&
    kinds.includes(t.kind) && phases.includes(t.phase) && release(t.from) && release(t.to) && t.from.id !== t.to.id &&
    (t.payload === undefined || t.payload !== null && typeof t.payload === 'object' && !Array.isArray(t.payload));
}

/** transition.json, or null when absent; an invalid one is null too (stage 0 sets it aside as transition.stale.json). */
export function readTransition(location) {
  let t;
  try { t = readLimited(location.transition, 64 * 1024); }
  catch { return null; }
  return validTransition(t) ? t : null;
}

/**
 * Creates transition.json in phase `requested` (CONTRACT §I1.5): only when none exists, by the running release
 * (`from`), after every component stopped and the snapshot was taken. W: temp file .transition-<uuid> → fsync →
 * link() onto transition.json (which, unlike rename, never replaces an existing record) → unlink the temp → fsync <c>.
 * Returns the record.
 */
export async function requestTransition(location, { kind, from, to, payload = {} }) {
  const now = new Date().toISOString();
  const value = { schema: 1, id: randomUUID(), kind, from: { version: from.version, id: from.id },
    to: { version: to.version, id: to.id }, phase: 'requested', reason: null, createdAt: now, updatedAt: now,
    trialStartedAt: null, payload };
  if (!validTransition(value)) throw new Failure('transition-invalid');
  const temp = join(location.root, `.transition-${randomUUID()}`);
  const file = await open(temp, 'wx', 0o600);
  try {
    await file.writeFile(`${JSON.stringify(value)}\n`);
    await file.sync();
  } finally { await file.close(); }
  try { await link(temp, location.transition); }
  catch (error) { throw new Failure(error.code === 'EEXIST' ? 'transition-exists' : 'state-write-failed'); }
  finally { await unlink(temp).catch(() => {}); }
  await syncPath(location.root);
  return value;
}

/**
 * Deletes transition `id` (D: unlink → fsync <c>) when it is still the one on disk and in a phase this release cleans
 * up: committed with to = self, rolled-back/rejected with from = self. Returns whether it deleted.
 */
export async function settleTransition(location, id, self) {
  const t = readTransition(location);
  if (!t || t.id !== id) return false;
  const ours = t.phase === 'committed' && t.to.id === self.id || ['rolled-back', 'rejected'].includes(t.phase) && t.from.id === self.id;
  if (!ours) return false;
  await unlink(location.transition);
  await syncPath(location.root);
  return true;
}
