// The guard of tools/client-lock-sync.mjs: apps/client/package-lock.json (the release kit's install, until the kit runs
// `npm ci` at the repository root) resolves every client package exactly as the root lockfile does. Delete with it.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compareClientLock } from './client-lock-sync.mjs';

const repo = new URL('..', import.meta.url);
const read = (path) => JSON.parse(readFileSync(new URL(path, repo), 'utf8'));

test('the client lockfile resolves every package as the root lockfile does', () => {
  const clientLock = read('apps/client/package-lock.json');
  const { compared, problems } = compareClientLock({
    clientLock, rootLock: read('package-lock.json'), clientPackage: read('apps/client/package.json'),
  });
  assert.deepEqual(problems, []);
  assert.equal(compared, Object.keys(clientLock.packages).length - 1);
});

const pkg = { devDependencies: { a: '1.0.0' } };
const lock = (packages) => ({ lockfileVersion: 3, packages });
const entry = (version) => ({ version, resolved: `https://registry.npmjs.org/a/-/a-${version}.tgz`, integrity: `sha512-${version}` });

test('a hoisted or workspace-nested package that matches is in sync', () => {
  const clientLock = lock({ '': pkg, 'node_modules/a': entry('1.0.0'), 'node_modules/a/node_modules/b': entry('2.0.0') });
  const rootLock = lock({
    'apps/client': pkg, 'node_modules/a': entry('9.9.9'), 'apps/client/node_modules/a': entry('1.0.0'),
    'node_modules/a/node_modules/b': entry('2.0.0'),
  });
  assert.deepEqual(compareClientLock({ clientLock, rootLock, clientPackage: pkg }), { compared: 2, problems: [] });
});

test('a changed version, integrity or resolved, a missing package and a drifted spec are each reported', () => {
  const clientLock = lock({ '': pkg, 'node_modules/a': entry('1.0.0'), 'node_modules/gone': entry('1.0.0') });
  const rootLock = lock({ 'apps/client': { devDependencies: { a: '1.0.1' } }, 'node_modules/a': entry('1.0.1') });
  const { problems } = compareClientLock({ clientLock, rootLock, clientPackage: { devDependencies: { a: '1.0.2' } } });
  assert.deepEqual(problems, [
    'devDependencies: apps/client/package.json has {"a":"1.0.2"}, apps/client/package-lock.json {"a":"1.0.0"}',
    'devDependencies: apps/client/package.json has {"a":"1.0.2"}, package-lock.json (apps/client) {"a":"1.0.1"}',
    'node_modules/a version: apps/client/package-lock.json 1.0.0, package-lock.json 1.0.1',
    'node_modules/a resolved: apps/client/package-lock.json https://registry.npmjs.org/a/-/a-1.0.0.tgz, package-lock.json https://registry.npmjs.org/a/-/a-1.0.1.tgz',
    'node_modules/a integrity: apps/client/package-lock.json sha512-1.0.0, package-lock.json sha512-1.0.1',
    'node_modules/gone: missing from package-lock.json',
  ]);
});
