#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseHostVersion, parseReleasePayloadVersion } from '@polyforge/contract';
import { buildStation } from './build-station.mjs';
import { nativeFilename, PTY_ENTRY, requiredFiles } from '@polyforge/host';
import { bundleInputs, stationEntries } from './package.mjs';

const usage = 'Usage: node native-package.mjs --unsigned --version V --min-client V [--os linux|darwin] --arch amd64|arm64\n'
  + '  --pf-artifact DIR --runtime DIR --tailscale DIR (Linux only) --web DIR --hostop FILE --out DIR [--prune-dev]';

// The tar name is the commit marker: discovery sees a build only once both the tar and its sidecar exist.
function publish(tree, names, out, name, pruneDev, os) {
  const dest = join(out, name), partial = `${dest}.partial`;
  try {
    const env = { ...process.env, LC_ALL: 'C' };
    delete env.TAR_OPTIONS;
    execFileSync('tar', ['--create', '--format=ustar', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
      '--file', partial, '--directory', tree, '--no-recursion', '--null', '--files-from=-'], {
      env, input: names.sort().join('\0') + '\0', stdio: ['pipe', 'ignore', 'pipe'],
    });
    const sha256 = createHash('sha256').update(readFileSync(partial)).digest('hex');
    writeFileSync(`${dest}.sha256`, `${sha256}  ${name}\n`);
    renameSync(partial, dest);
  } finally { rmSync(partial, { force: true }); }
  if (!pruneDev) return;
  const published = readdirSync(out).flatMap(file => {
    const match = /^polyforge-host-(.+)-(linux|darwin)-(amd64|arm64)\.tar$/.exec(file);
    const time = match?.[2] === os && parseHostVersion(match[1])?.local;
    return time && existsSync(join(out, `${file}.sha256`)) ? [{ file, time }] : [];
  });
  published.sort((a, b) => a.time === b.time ? (a.file < b.file ? 1 : -1) : (a.time < b.time ? 1 : -1));
  for (const { file } of published.slice(3)) {
    rmSync(join(out, file));
    rmSync(join(out, `${file}.sha256`), { force: true });
  }
}

async function main() {
  const mandatory = ['version', 'min-client', 'arch', 'pf-artifact', 'runtime', 'web', 'hostop', 'out'];
  const { values: o } = parseArgs({ options: {
    ...Object.fromEntries(mandatory.map(key => [key, { type: 'string' }])),
    os: { type: 'string', default: 'linux' }, unsigned: { type: 'boolean' }, 'prune-dev': { type: 'boolean' },
    tailscale: { type: 'string' },
  } });
  if (!o.unsigned || mandatory.some(key => !o[key])) throw new Error(usage);
  const { arch, os, version } = o;
  // The embedded Tailscale node ships only in Linux host tars (the Mac's own host has no tailscaled unit).
  if ((os === 'linux') !== Boolean(o.tailscale)) throw new Error(usage);
  const name = nativeFilename(version, arch, os);
  const minClient = o['min-client'];
  if (!parseReleasePayloadVersion(minClient)) throw new Error('Expected --min-client as a Polyforge release version');
  if (o['prune-dev'] && !parseHostVersion(version).local) throw new Error(usage);
  const built = mkdtempSync(join(tmpdir(), 'pf-native-build-'));
  try {
    const { artifact, stamp, entries } = await bundleInputs(o, built);
    if (os === 'darwin') entries.push([join(artifact, 'pf-pty'), PTY_ENTRY, 0o755]);
    if (os === 'linux') {
      // The embedded Tailscale node (tailscale.json pins): the release's own tailscale/tailscaled and their LICENSE,
      // exactly those three files, like the runtime beside them.
      const dir = resolve(o.tailscale);
      if (readdirSync(dir).sort().join() !== 'LICENSE,tailscale,tailscaled') {
        throw new Error('Expected --tailscale to hold exactly tailscale, tailscaled and LICENSE.');
      }
      entries.push([join(dir, 'tailscale'), 'tailscale/tailscale', 0o755], [join(dir, 'tailscaled'), 'tailscale/tailscaled', 0o755],
        [join(dir, 'LICENSE'), 'tailscale/LICENSE', 0o644]);
    }
    if (stamp.version !== version || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(stamp.commit)) {
      throw new Error('The pf artifact must report the exact native package version and a Git commit');
    }
    await buildStation({ out: built, ...stamp });
    const release = join(built, '.release.json');
    writeFileSync(release, JSON.stringify({ version, platform: `${os}/${arch}`, commit: stamp.commit, minClient }) + '\n');
    entries.push(...await stationEntries(built), [release, '.release.json', 0o644], [resolve(o.hostop), 'hostop/hostop.mjs', 0o644]);
    const names = entries.map(entry => entry[1]);
    const tailscaleFiles = os === 'linux' ? ['tailscale/tailscale', 'tailscale/tailscaled', 'tailscale/LICENSE'] : [];
    const missing = [...requiredFiles, ...tailscaleFiles, ...(os === 'darwin' ? [PTY_ENTRY] : [])].filter(file => !names.includes(file));
    if (missing.length) throw new Error(`Missing native tar entries: ${missing.join(', ')}`);
    const tree = join(built, 'tree');
    for (const [source, entry, mode] of entries) {
      const dest = join(tree, entry);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest, constants.COPYFILE_EXCL);
      chmodSync(dest, mode);
    }
    mkdirSync(o.out, { recursive: true });
    publish(tree, names, resolve(o.out), name, o['prune-dev'], os);
    console.log(join(resolve(o.out), name));
  } finally { rmSync(built, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
