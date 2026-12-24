// A gh release for the GitHub tests (github.ts): the official cli/cli URLs answered in memory, with a tarball that
// holds fixtures/gh-fake.sh as gh_<version>_<target>/bin/gh (a zip for macOS) and that release's checksums file. Shared by
// test/github.test.ts and the client's Playwright spec (client/test/github-auth.spec.ts).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const releases = 'https://github.com/cli/cli/releases';

/**
 * What the next requests meet: `offline` fails every request as an unresolvable github.com; `corrupt` gives the
 * checksums file another sha256 for the tarball; `missing` answers the tarball with 404; `hold` stops the tarball after
 * its first chunk until `release()`.
 */
export type ReleaseMode = { offline?: boolean; corrupt?: boolean; missing?: boolean; hold?: boolean };

/** `fakeGh`: fixtures/gh-fake.sh (callers name it: the Playwright spec loads this file without import.meta). */
export function ghRelease(fakeGh: string, version = '2.106.0', target: 'linux_amd64' | 'macOS_arm64' = 'linux_amd64') {
  const folder = `gh_${version}_${target}`;
  const zip = target === 'macOS_arm64';
  const asset = `${folder}.${zip ? 'zip' : 'tar.gz'}`;
  const build = mkdtempSync(join(tmpdir(), 'pf-gh-release-'));
  let tarball: Buffer;
  try {
    const bin = join(build, folder, 'bin');
    mkdirSync(bin, { recursive: true });
    copyFileSync(fakeGh, join(bin, 'gh'));
    chmodSync(join(bin, 'gh'), 0o755);
    // Big enough for several chunks, so a held download has shown progress before it stops.
    execFileSync('dd', ['if=/dev/urandom', `of=${join(build, folder, 'LICENSE')}`, 'bs=65536', 'count=4'], { stdio: 'ignore' });
    if (zip) execFileSync('python3', ['-I', '-m', 'zipfile', '-c', asset, folder], { cwd: build });
    else execFileSync('tar', ['-czf', join(build, asset), '-C', build, folder]);
    tarball = readFileSync(join(build, asset));
  } finally { rmSync(build, { recursive: true, force: true }); }
  const sha256 = createHash('sha256').update(tarball).digest('hex');
  const mode: ReleaseMode = {};
  const calls: string[] = [];
  let release = () => {};
  let held = new Promise<void>(resolve => { release = resolve; });
  const checksums = (corrupt: boolean) => [
    `${'1'.repeat(64)}  gh_${version}_linux_386.tar.gz`,
    `${corrupt ? '0'.repeat(64) : sha256}  ${asset}`,
    `${'2'.repeat(64)}  gh_${version}_linux_arm64.tar.gz`,
  ].join('\n') + '\n';

  const request = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    calls.push(url);
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    if (mode.offline) {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' }) });
    }
    if (url === `${releases}/latest`) {
      return new Response(null, { status: 302, headers: { location: `${releases}/tag/v${version}` } });
    }
    if (url === `${releases}/download/v${version}/gh_${version}_checksums.txt`) return new Response(checksums(Boolean(mode.corrupt)));
    if (url === `${releases}/download/v${version}/${asset}` && !mode.missing) {
      const chunk = 32 * 1024;
      let offset = 0;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (offset > 0 && mode.hold) {
            await new Promise<void>((resolve, reject) => {
              void held.then(resolve);
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            }).catch(error => controller.error(error));
          }
          if (signal?.aborted) return;
          if (offset >= tarball.length) return controller.close();
          controller.enqueue(new Uint8Array(tarball.subarray(offset, offset + chunk)));
          offset += chunk;
        },
      });
      return new Response(body, { headers: { 'content-length': String(tarball.length) } });
    }
    return new Response('Not Found', { status: 404 });
  }) as typeof fetch;

  return {
    version, asset, sha256, size: tarball.length, mode, calls, request,
    /** Lets a held download go on; the next hold waits again. */
    release() {
      release();
      held = new Promise<void>(resolve => { release = resolve; });
    },
  };
}
