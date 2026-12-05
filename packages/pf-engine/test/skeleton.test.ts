// The dev.29 package skeleton (polyforge#286 K0 F0): every TS pf package is an ES module whose exports map one
// wildcard "./*" to src/*/index.ts under the "source" condition (dist/*.mjs otherwise), and pf-core's subpaths —
// including aihub, capsule, machinesign and secretpat — resolve from a sibling workspace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const packages = new URL('../../', import.meta.url);
const wildcard = { source: './src/*/index.ts', default: './dist/*.mjs' };

for (const name of ['pf-engine', 'pf-cli', 'harness', 'pf-station', 'pf-core']) {
  test(`${name}: type module, wildcard exports`, { timeout: 10_000 }, () => {
    const pkg = JSON.parse(readFileSync(new URL(`${name}/package.json`, packages), 'utf8'));
    assert.equal(pkg.name, `@polyforge/${name}`);
    assert.equal(pkg.type, 'module');
    assert.deepEqual(pkg.exports['./*'], wildcard);
    assert.equal(typeof pkg.scripts['test:unit'], 'string');
    assert.equal(typeof pkg.scripts.typecheck, 'string');
  });
}

for (const sub of ['contract', 'config', 'layout', 'atomicfile', 'workflow', 'yaml', 'aihub', 'capsule', 'machinesign', 'secretpat']) {
  test(`@polyforge/pf-core/${sub} resolves to its source`, { timeout: 30_000 }, async () => {
    const url = import.meta.resolve(`@polyforge/pf-core/${sub}`);
    assert.equal(fileURLToPath(url), fileURLToPath(new URL(`pf-core/src/${sub}/index.ts`, packages)));
    const mod = await import(`@polyforge/pf-core/${sub}`);
    assert.ok(Object.keys(mod).length > 0);
  });
}
