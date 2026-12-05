// A Kiri release package for the tests of container-engine-install.ts and host-containers.ts: a real Debian package
// (dpkg-deb --build) with the four files the install takes, as shell scripts that answer their version, served by a
// fetch of its own (or stalled after a first chunk, for the cancel and kill -9 cases).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { KiriRelease } from '../container-engine-install.ts';

export type PackageOptions = { version?: string; kiriSays?: string; missing?: string };

/** Builds kiri_<version>_amd64.deb under `dir`; answers the release (its true pins) and the bytes. */
export function kiriPackage(dir: string, { version = '0.3.0', kiriSays, missing }: PackageOptions = {}): { release: KiriRelease; bytes: Buffer } {
  const root = join(dir, `pkg-${version}`);
  const files: Record<string, string> = {
    'usr/bin/kiri': `#!/bin/sh\necho "${kiriSays ?? `kiri ${version}`}"\n`,
    'usr/bin/kiri-init': '#!/bin/sh\nexit 0\n',
    'usr/libexec/kiri/bin/docker': '#!/bin/sh\necho "Docker version 29.9.2, build a82e528"\n',
    'usr/libexec/kiri/cli-plugins/docker-buildx': '#!/bin/sh\necho "github.com/docker/buildx v0.38.1 0dbe87f"\n',
    'usr/lib/kiri/kiri-window': '#!/bin/sh\nexit 0\n',
    'lib/systemd/system/kiri.service': '[Service]\n',
  };
  for (const [path, text] of Object.entries(files)) {
    if (path === missing) continue;
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
    chmodSync(join(root, path), 0o755);
  }
  mkdirSync(join(root, 'DEBIAN'), { recursive: true });
  writeFileSync(join(root, 'DEBIAN', 'control'), `Package: kiri\nVersion: ${version}\nArchitecture: amd64\nMaintainer: test <t@example.com>\nDescription: test\n`);
  const file = `kiri_${version}_amd64.deb`;
  const out = join(dir, file);
  execFileSync('dpkg-deb', ['--build', '--root-owner-group', '-Zxz', root, out], { stdio: 'ignore' });
  const bytes = readFileSync(out);
  return { bytes, release: { version, file, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    url: `https://github.com/libracoder/kiri/releases/download/v${version}/${file}` } };
}

/** A fetch serving `bytes` for `url` (404 otherwise); with `stall`, the body stops after its first 64 KiB until aborted. */
export function serve(url: string, bytes: Buffer, { stall = false, calls = [] as string[] } = {}): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(input));
    if (String(input) !== url) return new Response('Not Found', { status: 404 });
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (!stall) {
          controller.enqueue(new Uint8Array(bytes));
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(bytes.subarray(0, 64 * 1024)));
        signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      },
    });
    return new Response(body, { headers: { 'content-length': String(bytes.length) } });
  }) as typeof fetch;
}
