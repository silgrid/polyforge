#!/usr/bin/env node
// client-lock-sync: apps/client/package-lock.json must resolve every client package exactly as the root
// package-lock.json (the npm workspaces' one lockfile) resolves it for the apps/client workspace: same version,
// resolved and integrity, and the same dependency specs as apps/client/package.json.
//
// Transition code (polyforge#286 dev.29): the release kit still installs the snapshot client from its own lockfile
// (tools/release/lib/steps/deps.sh, `npm --prefix client ci`). Delete this file, its test and
// apps/client/package-lock.json once the kit installs with `npm ci` at the repository root.
//
// A client dependency change updates both lockfiles: `npm install` at the root, then
//   cd apps/client && npm install --package-lock-only --workspaces=false --ignore-scripts
//
// Usage: node tools/client-lock-sync.mjs [client-lock] [root-lock] [client-package.json]
// (defaults: the repository's files); prints the problems and exits 1 when there is any.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const WORKSPACE = 'apps/client';
const FIELDS = ['version', 'resolved', 'integrity'];
const SPECS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

const canonical = (specs) => JSON.stringify(Object.fromEntries(Object.entries(specs ?? {}).sort(([a], [b]) => a.localeCompare(b))));

// compareClientLock answers how many client lockfile packages were compared and every difference found. A client
// package `node_modules/x` is looked up in the root lockfile where npm installs it for the workspace: nested under
// apps/client/ when the root tree has a conflicting x, hoisted to the root otherwise.
export function compareClientLock({ clientLock, rootLock, clientPackage }) {
  const problems = [];
  const root = rootLock.packages ?? {};
  const own = clientLock.packages?.[''] ?? {};
  const workspace = root[WORKSPACE] ?? {};
  for (const field of SPECS) {
    const want = canonical(clientPackage[field]);
    if (canonical(own[field]) !== want) {
      problems.push(`${field}: apps/client/package.json has ${want}, apps/client/package-lock.json ${canonical(own[field])}`);
    }
    if (canonical(workspace[field]) !== want) {
      problems.push(`${field}: apps/client/package.json has ${want}, package-lock.json (${WORKSPACE}) ${canonical(workspace[field])}`);
    }
  }
  let compared = 0;
  for (const [key, entry] of Object.entries(clientLock.packages ?? {})) {
    if (key === '') continue;
    const other = root[`${WORKSPACE}/${key}`] ?? root[key];
    if (!other) {
      problems.push(`${key}: missing from package-lock.json`);
      continue;
    }
    compared++;
    for (const field of FIELDS) {
      if (entry[field] !== other[field]) {
        problems.push(`${key} ${field}: apps/client/package-lock.json ${entry[field]}, package-lock.json ${other[field]}`);
      }
    }
  }
  return { compared, problems };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const repo = new URL('..', import.meta.url);
  const read = (path, fallback) => JSON.parse(readFileSync(path ?? new URL(fallback, repo), 'utf8'));
  const [clientPath, rootPath, packagePath] = process.argv.slice(2);
  const { compared, problems } = compareClientLock({
    clientLock: read(clientPath, 'apps/client/package-lock.json'),
    rootLock: read(rootPath, 'package-lock.json'),
    clientPackage: read(packagePath, 'apps/client/package.json'),
  });
  for (const problem of problems) console.log(problem);
  console.log(`client-lock-sync: ${compared} packages compared, ${problems.length} differences`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
