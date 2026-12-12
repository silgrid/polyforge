import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { NativeClientError } from '../shared/native-remote.ts';
import { holdDevBuild, type RootSetupSelection } from './root-setup-staging.ts';
// @ts-expect-error -- The packer's JavaScript verifier has no declarations.
import { verifyNativeTar } from '../../../workstation/bundle/native-layout.mjs';

/** Main only: the path is chosen by the native file dialog, never sent by a renderer or a host. */
export async function readLocalDevBuild(path: string) {
  const limit = 512 * 1024 * 1024;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size <= 0 || info.size > limit) throw new Error('invalid archive size');
      bytes = Buffer.alloc(info.size);
      for (let offset = 0; offset < bytes.length;) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) throw new Error('short archive');
        offset += bytesRead;
      }
      if ((await file.read(Buffer.alloc(1), 0, 1, bytes.length)).bytesRead) throw new Error('archive size changed');
    } finally { await file.close(); }
    const temp = await mkdtemp(join(tmpdir(), 'polyforge-local-build-'));
    try {
      const snapshot = join(temp, 'host.tar');
      await writeFile(snapshot, bytes, { mode: 0o600, flag: 'wx' });
      const { release } = verifyNativeTar(snapshot, createHash('sha256').update(bytes).digest('hex')) as { release: RootSetupSelection };
      if (basename(path) !== `polyforge-host-${release.version}-${release.platform.replace('/', '-')}.tar`) throw new Error('archive name mismatch');
      return holdDevBuild(release, bytes);
    } finally { await rm(temp, { recursive: true, force: true }); }
  } catch { throw new NativeClientError('无法验证本机开发包。请选择原始 Linux 构建归档。'); }
}
