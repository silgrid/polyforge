// A stand-in for nodejs.org/dist (and its npmmirror copy) for 「安装 Node.js」: index.json with LTS and current
// releases, each release's SHASUMS256.txt and one .tar.gz laid out as nodejs.org's, whose bin/node answers `--version`
// with the release and otherwise runs this test's own Node (PF_TEST_NODE set to the release), and whose npm records its
// arguments and environment's names in ~/.local/npm-args.json and installs Pi as npm would from a fixture tarball
// (`fixture tarball <version>`): a command that prints its version only when it runs on this Node.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ltsVersion = 'v24.99.0';
export const officialDist = 'https://nodejs.example.test/dist';
export const mirrorDist = 'https://mirror.example.test/node';

const fakeNpm = (version: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
fs.writeFileSync(path.join(__dirname, '../../../../npm-args.json'), JSON.stringify({ args, env: Object.keys(process.env).sort() }));
const pi = fs.readFileSync(args.at(-1), 'utf8').split(' ').pop();
const pkg = path.join(prefix, 'lib/node_modules/@earendil-works/pi-coding-agent');
fs.mkdirSync(path.join(pkg, 'dist/bundle'), { recursive: true });
fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ engines: { node: '>=22.19.0' } }));
fs.writeFileSync(path.join(pkg, 'dist/bundle/cli.js'),
  '#!/usr/bin/env node\\nconsole.log(process.env.PF_TEST_NODE === ' + JSON.stringify(${JSON.stringify(version)}) + ' ? ' + JSON.stringify(pi) + ' : "another node");\\n',
  { mode: 0o755 });
fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true });
fs.rmSync(path.join(prefix, 'bin/pi'), { force: true });
fs.symlinkSync('../lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', path.join(prefix, 'bin/pi'));
`;

/** The tarball bytes of `version` for this machine's architecture. */
export async function nodeTarball(version: string): Promise<{ asset: string; bytes: Buffer }> {
  const top = `node-${version}-linux-${process.arch}`;
  const work = await mkdtemp(join(tmpdir(), 'node-dist-'));
  try {
    const root = join(work, top);
    await mkdir(join(root, 'bin'), { recursive: true });
    await mkdir(join(root, 'lib/node_modules/npm/bin'), { recursive: true });
    await mkdir(join(root, 'include/node'), { recursive: true });
    await mkdir(join(root, 'share/doc'), { recursive: true });
    await writeFile(join(root, 'bin/node'), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\n` +
      `PF_TEST_NODE=${version} exec ${process.execPath} "$@"\n`, { mode: 0o755 });
    await writeFile(join(root, 'lib/node_modules/npm/bin/npm-cli.js'), fakeNpm(version), { mode: 0o755 });
    await writeFile(join(root, 'lib/node_modules/npm/bin/npx-cli.js'), '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });
    await writeFile(join(root, 'include/node/node.h'), '/* header */\n');
    await writeFile(join(root, 'README.md'), 'readme\n');
    await symlink('../lib/node_modules/npm/bin/npm-cli.js', join(root, 'bin/npm'));
    await symlink('../lib/node_modules/npm/bin/npx-cli.js', join(root, 'bin/npx'));
    const asset = `${top}.tar.gz`;
    execFileSync('tar', ['-czf', join(work, asset), '-C', work, top]);
    return { asset, bytes: await readFile(join(work, asset)) };
  } finally { await rm(work, { recursive: true, force: true }); }
}

/**
 * A fetch serving nodejs.org's index.json (the newest LTS `version`, a newer current release above it), its SHASUMS256.txt
 * (with `sum` in place of the real sha256 when given) and the tarball from either origin; `seen` collects each URL.
 */
export async function nodeDist({ version = ltsVersion, sum, seen = [] }: { version?: string; sum?: string; seen?: string[] } = {}): Promise<typeof fetch> {
  const { asset, bytes } = await nodeTarball(version);
  const sha = sum ?? createHash('sha256').update(bytes).digest('hex');
  const files = [`linux-${process.arch}`, 'linux-x64', 'linux-arm64', 'osx-arm64-tar'];
  const index = [{ version: 'v99.0.0', lts: false, files }, { version, lts: 'Test', files }, { version: 'v22.1.0', lts: 'Older', files }];
  return async url => {
    const href = String(url);
    seen.push(href);
    if (href === `${officialDist}/index.json`) return Response.json(index);
    if (href === `${officialDist}/${version}/SHASUMS256.txt`) return new Response(`${'0'.repeat(64)}  other.tar.gz\n${sha}  ${asset}\n`);
    if (href === `${officialDist}/${version}/${asset}` || href === `${mirrorDist}/${version}/${asset}`) return new Response(bytes);
    return new Response('', { status: 404 });
  };
}
