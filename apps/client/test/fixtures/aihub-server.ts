// A temp "server" for the shared AIHub upgrade's tests (polyforge#302): a work directory, fake bins (curl copies served
// files, docker fails unless a case writes its own), a deploy package and an image archive to serve, and a sh runner
// with only PATH, HOME and LC_ALL. No network, no real Docker.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import type { AihubSource } from '../../src/shared/aihub-upgrade.ts';

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** A temp server: work dir, fake bins, served files (by URL base name), and a sh runner with only PATH and HOME. */
export function server(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), 'pf-b1-hubupg-scripts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), served = join(root, 'served'), work = join(root, 'work');
  mkdirSync(bin); mkdirSync(served);
  const write = (name: string, text: string) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755); };
  // curl --proto =https -fsSL --retry 3 -o OUT URL: copies served/<base name of URL>, fails for a missing one
  write('curl', '#!/bin/sh\nout=; url=\nwhile [ $# -gt 0 ]; do case $1 in -o) out=$2; shift ;; https://*) url=$1 ;; esac; shift; done\n' +
    `echo "$url" >> ${join(root, 'curl.log')}\n` +
    `cp "${served}/\${url##*/}" "$out"\n`);
  // No case reaches a real Docker: the default docker answers nothing and fails; a case writes its own.
  write('docker', '#!/bin/sh\nexit 1\n');
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, LC_ALL: 'C' };
  const sh = (script: string) => {
    const result = spawnSync('sh', ['-c', script], { env, encoding: 'utf8', timeout: 20_000 });
    return { code: result.status, stdout: result.stdout.split('\n').filter(Boolean), stderr: result.stderr };
  };
  return { root, bin, served, work, write, sh, env };
}

/**
 * A deploy package and an image archive to serve. Its deploy.sh prints its args, the container, two steps, a plan and
 * the deployed line, sleeping `sleep` seconds between; `deploy` replaces that script.
 */
export function publish(s: ReturnType<typeof server>, version = '0.3.0-beta.1', sleep = 0, deploy?: string): AihubSource {
  const kit = join(s.root, 'kit');
  rmSync(kit, { recursive: true, force: true });
  mkdirSync(join(kit, 'sql'), { recursive: true });
  writeFileSync(join(kit, 'deploy.sh'), deploy ?? '#!/bin/sh\necho "args: $*"\necho "container: ${AIHUB_CONTAINER:-none}"\n' +
    'echo "== step 0: preflight =="\nprintf "@plan\\trunning\\tv0.3.0-dev.31\\n"\nprintf "@plan\\tsql\\tnone\\n"\n' +
    `sleep ${sleep}\necho "== step 7: verify =="\necho "deployed=v${version} previous=v0.3.0-dev.31"\n`);
  const kitFile = `polyforge-aihub-deploy-${version}.tar.gz`, archiveFile = `polyforge-aihub-${version}-amd64.tar.zst`;
  execFileSync('tar', ['-czf', join(s.served, kitFile), '-C', kit, '.']);
  writeFileSync(join(s.served, archiveFile), `archive ${version}`);
  const file = (name: string) => ({ url: `https://dl.example.test/channels/dev/aihub/amd64/${name}`, file: name,
    sha256: sha(readFileSync(join(s.served, name))), size: statSync(join(s.served, name)).size });
  return { version, arch: 'amd64', archive: file(archiveFile), deploy: file(kitFile), imageId: `sha256:${'a'.repeat(64)}`, manifestDigest: `sha256:${'b'.repeat(64)}` };
}

