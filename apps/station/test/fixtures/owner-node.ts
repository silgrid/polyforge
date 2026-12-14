// An owner's own Node under `<dir>` (bin/node, bin/npm), laid out as nodejs.org's tarball unpacks: bin/node answers
// `--version` with the release and otherwise runs this test's own Node (PF_TEST_NODE set to the release), and npm
// records its arguments and environment's names in <dir>/npm-args.json and installs Pi as npm would from the release's
// spec (`npm install @earendil-works/pi-coding-agent@1.8.0`): a command that prints its version only when it runs on
// this Node.
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fakeNpm = (version: string) => `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
const prefix = args[args.indexOf('--prefix') + 1];
fs.writeFileSync(path.join(__dirname, '../../../../npm-args.json'), JSON.stringify({ args, env: Object.keys(process.env).sort() }));
const pi = args.at(-1).split('@').at(-1);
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

/** Places Node `version` (`v24.99.0`) with its npm under `dir`. */
export async function ownerNode(dir: string, version: string): Promise<void> {
  await mkdir(join(dir, 'bin'), { recursive: true });
  await mkdir(join(dir, 'lib/node_modules/npm/bin'), { recursive: true });
  await writeFile(join(dir, 'bin/node'), `#!/bin/sh\nif [ "$1" = --version ]; then echo ${version}; exit 0; fi\n` +
    `PF_TEST_NODE=${version} exec ${process.execPath} "$@"\n`, { mode: 0o755 });
  await writeFile(join(dir, 'lib/node_modules/npm/bin/npm-cli.js'), fakeNpm(version), { mode: 0o755 });
  await symlink('../lib/node_modules/npm/bin/npm-cli.js', join(dir, 'bin/npm'));
}
