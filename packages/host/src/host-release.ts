import { runFile } from '@polyforge/kernel';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { download, fail, megabytes, type DownloadOptions } from './tool-install.ts';

/** A host package as its channel's signed envelope names it. */
export type HostRelease = { version: string; platform: 'linux/amd64' | 'linux/arm64' | 'darwin/arm64'; sha256: string; url: string };

/**
 * Makes `<releases>/<version>` from the package: downloaded, checked against the envelope's digest, unpacked beside it,
 * stamped with its source as hostop records it, then published by rename; returns its path.
 */
export async function prepareHostRelease(releases: string, { version, platform, sha256, url }: HostRelease,
  { signal, progress, request = fetch }: Pick<DownloadOptions, 'signal' | 'progress'> & { request?: typeof fetch }): Promise<string> {
  const final = join(releases, version);
  // Not the names the client's preparation over SSH uses (hostop-artifact.ts): both may run at once.
  const staging = `${final}.page.partial`, archive = join(releases, '.dl', `${version}.page.tar.partial`);
  const existing = await readFile(join(final, '.release.json'), 'utf8').then(JSON.parse, () => undefined);
  if (existing?.source?.sha256 === sha256) return final;
  await mkdir(join(releases, '.dl'), { recursive: true, mode: 0o700 });
  const clear = () => Promise.all([archive, staging].map(path => rm(path, { recursive: true, force: true })));
  await clear();
  try {
    const { digests } = await download(request, url, archive, { origin: { host: new URL(url).host, name: '更新频道', size: megabytes, stallHint: true },
      name: '主机安装包', limit: 1024 ** 3, downloadMs: 30 * 60_000, stallMs: 120_000, signal, hashes: ['sha256'], progress });
    if (digests.sha256!.toString('hex') !== sha256) fail('package-invalid', '主机安装包校验失败，已拒绝更新。');
    await mkdir(staging, { mode: 0o700 });
    const unpacked = await runFile('tar', ['-xf', archive, '--no-same-owner', '-C', staging], { timeoutMs: 120_000, signal, env: { PATH: process.env.PATH } });
    signal.throwIfAborted();
    if (unpacked.code !== 0) fail('package-invalid', '主机安装包解压失败。', unpacked.stderr || unpacked.error);
    const metaPath = join(staging, '.release.json'), meta = JSON.parse(await readFile(metaPath, 'utf8'));
    if (meta.version !== version || meta.platform !== platform) fail('package-invalid', '主机安装包的版本或平台不对，已拒绝更新。');
    await writeFile(metaPath, `${JSON.stringify({ ...meta, source: { type: 'channel', sha256 } })}\n`);
    // A visible release must not outlive its contents after power loss.
    await runFile('sync', ['-f', staging], { timeoutMs: 120_000, env: { PATH: process.env.PATH } });
    // The same version published again with other bytes replaces the one a rollback left here.
    await rm(final, { recursive: true, force: true });
    await rename(staging, final);
    return final;
  } finally { await clear(); }
}
