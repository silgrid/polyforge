import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseHostVersion } from '@polyforge/contract';

/** The pty the native host carries next to bin/pf (the station's terminal entry). */
export const PTY_ENTRY = 'bin/pf-pty';
/** Every file a native host tar must carry, in the archive's layout. */
export const requiredFiles = Object.freeze([
  'bin/pf', 'bin/pf.mjs', 'runtime/bin/node', 'runtime/LICENSE', 'station/station.mjs',
  'station/aihub/aihub', 'station/package.json', 'station/skills/polyforge/SKILL.md', 'station/skills/output-format/SKILL.md',
  'station/skills/lane-authoring/SKILL.md', 'station/skills/ticket-talk/SKILL.md', 'station/skills/polyforge-feedback/SKILL.md', 'station/skills/project-onboarding/SKILL.md',
  'hostop/hostop.mjs', 'tailscale/tailscale', 'tailscale/tailscaled',
  'tailscale/LICENSE', 'web/index.html', 'workflows/_butler/common.md', 'workflows/_butler/ticket.md',
  '.release.json',
]);

function supportedTarget(os: string, arch: string): boolean {
  return os === 'linux' ? ['amd64', 'arm64'].includes(arch) : os === 'darwin' && arch === 'arm64';
}

export function nativeFilename(version: string, arch: string, os: string = 'linux'): string {
  if (!parseHostVersion(version) || !supportedTarget(os, arch)) throw new Error('Invalid native host version or architecture for target OS');
  return `polyforge-host-${version}-${os}-${arch}.tar`;
}

/** The archive's `.release.json`, after its bytes match the digest the caller trusts. */
export function readNativeRelease(path: string, sha256: string): { version: string; platform: string; commit: string; minClient: string } {
  if (createHash('sha256').update(readFileSync(path)).digest('hex') !== sha256) throw new Error('Native tar SHA-256 mismatch');
  return JSON.parse(execFileSync('tar', ['-xOf', path, '.release.json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
