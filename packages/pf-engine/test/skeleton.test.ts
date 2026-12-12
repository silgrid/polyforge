import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packages = new URL('../../', import.meta.url);
const wildcard = { source: './src/*/index.ts', default: './dist/*.mjs' };

for (const name of ['pf-engine', 'pf', 'pf-station', 'pf-core']) {
  test(`${name}: type module, wildcard exports`, { timeout: 10_000 }, () => {
    const pkg = JSON.parse(readFileSync(new URL(name === 'pf' ? '../apps/pf/package.json' : `${name}/package.json`, packages), 'utf8'));
    assert.equal(pkg.name, `@polyforge/${name}`);
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.exports['./*'], wildcard);
    assert.equal(typeof pkg.scripts['test:unit'], 'string');
    assert.equal(typeof pkg.scripts.typecheck, 'string');
  });
}

test('session resolves to the shared harness entry', async () => {
  const pkg = JSON.parse(readFileSync(new URL('session/package.json', packages), 'utf8'));
  assert.equal(pkg.name, '@polyforge/session');
  assert.equal(pkg.type, 'module');
  assert.equal(typeof pkg.scripts['test:unit'], 'string');
  assert.equal(typeof pkg.scripts.typecheck, 'string');
  assert.equal(import.meta.resolve(pkg.name), new URL('session/src/index.ts', packages).href);
  assert.equal((await import('@polyforge/session')).DispositionStarted, 'started');
});

test('kernel resolves to its source and exposes atomic writes, YAML and secret patterns', async () => {
  const url = import.meta.resolve('@polyforge/kernel');
  assert.equal(fileURLToPath(url), fileURLToPath(new URL('kernel/src/index.ts', packages)));
  const kernel = await import('@polyforge/kernel');
  assert.equal(typeof kernel.write, 'function');
  assert.equal(typeof kernel.unmarshal, 'function');
  assert.equal(typeof kernel.mask, 'function');
});

test('the host contract resolves to the workspace entry', async () => {
  const url = import.meta.resolve('@polyforge/contract/host');
  assert.equal(fileURLToPath(url), fileURLToPath(new URL('contract/index.ts', packages)));
  const mod = await import('@polyforge/contract/host');
  assert.equal(typeof mod.marshal, 'function');
});

test('execution resolves to its source and exposes the capsule layout', async () => {
  const url = import.meta.resolve('@polyforge/execution');
  assert.equal(fileURLToPath(url), fileURLToPath(new URL('execution/src/index.ts', packages)));
  const { capsule } = await import('@polyforge/execution');
  assert.equal(capsule.ExecutionJSON, 'runtime-state/execution.json');
});

test('the hub entry exposes the AIHub client and machine signing', async () => {
  assert.equal(import.meta.resolve('@polyforge/hub'), new URL('hub/src/index.ts', packages).href);
  const mod = await import('@polyforge/hub');
  assert.equal(typeof mod.AihubClient, 'function');
  assert.equal(typeof mod.sign, 'function');
});

for (const name of ['settings', 'workspace']) {
  test(`@polyforge/${name} resolves to its source`, { timeout: 30_000 }, async () => {
    const url = import.meta.resolve(`@polyforge/${name}`);
    assert.equal(fileURLToPath(url), fileURLToPath(new URL(`${name}/src/index.ts`, packages)));
    const mod = await import(`@polyforge/${name}`);
    assert.ok(Object.keys(mod).length > 0);
  });
}

for (const sub of ['workflow']) {
  test(`@polyforge/pf-core/${sub} resolves to its source`, { timeout: 30_000 }, async () => {
    const url = import.meta.resolve(`@polyforge/pf-core/${sub}`);
    assert.equal(fileURLToPath(url), fileURLToPath(new URL(`pf-core/src/${sub}/index.ts`, packages)));
    const mod = await import(`@polyforge/pf-core/${sub}`);
    assert.ok(Object.keys(mod).length > 0);
  });
}
