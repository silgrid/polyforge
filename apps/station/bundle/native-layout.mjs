import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseHostVersion } from '../../../packages/contract/src/index.ts';

export const PTY_ENTRY = 'bin/pf-pty';
export const requiredFiles = Object.freeze([
  'bin/pf', 'bin/pf.mjs', 'runtime/bin/node', 'runtime/LICENSE', 'station/station.mjs',
  'station/aihub/aihub', 'station/package.json', 'station/skills/polyforge/SKILL.md', 'station/skills/output-format/SKILL.md',
  'station/skills/lane-authoring/SKILL.md', 'hostop/hostop.mjs', 'web/index.html', 'workflows/_butler/handbook.md', '.release.json',
]);

function supportedTarget(os, arch) {
  return os === 'linux' ? ['amd64', 'arm64'].includes(arch) : os === 'darwin' && arch === 'arm64';
}

export function nativeFilename(version, arch, os = 'linux') {
  if (!parseHostVersion(version) || !supportedTarget(os, arch)) throw new Error('Invalid native host version or architecture for target OS');
  return `polyforge-host-${version}-${os}-${arch}.tar`;
}

/** The archive's `.release.json`, after its bytes match the digest the caller trusts. */
export function readNativeRelease(path, sha256) {
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== sha256) throw new Error('Native tar SHA-256 mismatch');
  return JSON.parse(execFileSync('tar', ['-xOf', path, '.release.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
