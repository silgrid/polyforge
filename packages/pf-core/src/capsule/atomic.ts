// atomic.ts — the write-temp-then-rename the capsule's rewritten records
// use (Go: internal/common/atomicfile.Write): a temporary file beside the
// target, chmod'ed to perm, written and fsynced, renamed over the target,
// then the directory fsynced. lane B2 ports internal/common/atomicfile as
// pf-core's own module; this private copy goes once that lands.

import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export async function atomicWrite(path: string, data: Uint8Array, perm: number): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o755 });
  const tmp = join(dir, `.${basename(path)}.${randomBytes(6).toString('hex')}.tmp`);
  const f = await open(tmp, 'wx', 0o600);
  try {
    await f.chmod(perm);
    await f.write(data);
    await f.sync();
  } catch (e) {
    await f.close().catch(() => {});
    await rm(tmp, { force: true });
    throw e;
  }
  await f.close();
  try {
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
  const d = await open(dir, 'r');
  try {
    await d.sync();
  } finally {
    await d.close();
  }
}
