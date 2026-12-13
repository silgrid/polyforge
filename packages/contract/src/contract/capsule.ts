import { go, type GoType } from './gotype.ts';

export const DirArtifacts = 'artifacts';
export const DirRepos = 'repos';
export const CapsuleJSON = 'capsule.json';

/** capsule.json. */
export interface Identity {
  work_item_id?: string;
  capsule_id?: string;
  project?: string;
  bundle_name?: string;
  /** repo name → the SHA checked out at the latest materialization */
  repos?: Record<string, string> | null;
  created_at?: string;
}
export const Identity: GoType<Identity> = go.struct('capsule.Identity', () => [
  go.field('work_item_id', go.string),
  go.field('capsule_id', go.string),
  go.field('project', go.string),
  go.field('bundle_name', go.string),
  go.field('repos', go.map(go.string)),
  go.field('created_at', go.string),
]);

export function projectOfRef(ref: string): string {
  ref = ref.trim();
  if (ref === '' || ref.startsWith('wi_')) return '';
  for (const sep of ['#', '-']) {
    const i = ref.lastIndexOf(sep);
    if (i <= 0 || i === ref.length - 1) continue;
    const tail = ref.slice(i + 1);
    // strconv.ParseUint(tail, 10, 63)
    if (/^[0-9]+$/.test(tail) && BigInt(tail) < 1n << 63n) return ref.slice(0, i);
  }
  return '';
}
