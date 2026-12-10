// The native smoke of a host image (test-in-image.sh's native gate), run inside the image by the Bundle's own Node
// (runtime/bin/node, the one its station runs on): every native module (*.node) under DIR (an unpacked Bundle) is
// required, and git, ssh and node itself are run.
// These are the binaries an architecture mix-up breaks; the rest of the image is the same on both architectures.
//   node native-smoke.mjs ARCH DIR      ARCH: the image's Docker architecture (amd64, arm64)
// Prints one line per check; exit status 0 when every check passed, 1 when one failed, 2: usage.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';

const nodeArch = { amd64: 'x64', arm64: 'arm64' };

/** Every regular file named *.node under dir, sorted; symbolic links are not followed. */
export function nativeModules(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.node'))
    .map(entry => join(entry.parentPath, entry.name))
    .sort();
}

/** Runs FILE ARGS (PATH lookup, 30 s); its exit status and both outputs. */
function exec(file, args) {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: 30_000 });
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() || String(r.error?.message ?? r.signal ?? '') };
}

/** The checks as [name, ok, detail] rows, in order. */
export function smoke(arch, dir) {
  const rows = [];
  const load = createRequire(import.meta.url);
  for (const file of nativeModules(dir)) {
    try {
      load(file);
      rows.push([`require ${relative(dir, file)}`, true, '']);
    } catch (error) {
      rows.push([`require ${relative(dir, file)}`, false, error instanceof Error ? error.message.split('\n')[0] : String(error)]);
    }
  }
  const git = exec('git', ['--version']);
  rows.push(['git --version', git.ok && /^git version \d/.test(git.out), git.out]);
  // ssh -V prints its version on stderr.
  const ssh = exec('ssh', ['-V']);
  rows.push(['ssh -V', ssh.ok && /^OpenSSH_\d/.test(ssh.out), ssh.out]);
  const node = exec(process.execPath, ['-e', 'process.stdout.write(process.arch)']);
  rows.push(['node -e', node.ok && node.out === nodeArch[arch], `process.arch ${node.out}, want ${nodeArch[arch]}`]);
  return rows;
}

if (import.meta.main) {
  const [arch, dir, ...extra] = process.argv.slice(2);
  if (!Object.hasOwn(nodeArch, arch ?? '') || !dir || extra.length) {
    console.error('Usage: node native-smoke.mjs amd64|arm64 DIR');
    process.exitCode = 2;
  } else {
    const rows = smoke(arch, dir);
    for (const [name, ok, detail] of rows) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
    const modules = rows.filter(([name]) => name.startsWith('require ')).length;
    const failed = rows.filter(([, ok]) => !ok).length;
    console.log(`native: ${modules} native modules, ${failed} of ${rows.length} checks failed`);
    process.exitCode = failed ? 1 : 0;
  }
}
