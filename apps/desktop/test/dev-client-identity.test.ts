// carries: apps/desktop/scripts/client-identity.mjs, apps/desktop/scripts/package-mac.mjs,
// apps/desktop/scripts/package-linux.mjs, tools/dev-build.sh
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEV_APP_ID, DEV_PRODUCT_NAME, identityArgs, identityFor, isDevClient, validateAppRelease } from '../scripts/client-identity.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the channel package keeps its appId, productName and Electron userData directory', () => {
  assert.deepEqual([pkg.build.appId, pkg.build.productName], ['dev.polyforge.client', 'Polyforge']);
  // Electron derives app.name, and with it userData, from a top-level productName before name: there must be none.
  assert.equal(pkg.name, 'polyforge-client');
  assert.equal('productName' in pkg, false);
  assert.equal(isDevClient({}), false);
  assert.deepEqual(identityArgs(false), []);
  assert.deepEqual(identityFor(false, pkg.build), { appId: 'dev.polyforge.client', productName: 'Polyforge' });
});

test('the local dev client gets its own appId, productName and Electron userData directory', () => {
  const rc = identityFor(false, pkg.build);
  const dev = identityFor(true, pkg.build);
  assert.deepEqual(dev, { appId: 'dev.polyforge.client.dev', productName: 'Polyforge Dev' });
  assert.notEqual(dev.appId, rc.appId);
  assert.notEqual(dev.productName, rc.productName);
  // Electron takes app.name and the default userData directory from the packaged top-level productName.
  const args = identityArgs(true);
  assert.ok(args.includes(`--config.appId=${DEV_APP_ID}`));
  assert.ok(args.includes(`--config.productName=${DEV_PRODUCT_NAME}`));
  assert.ok(args.includes(`--config.extraMetadata.productName=${DEV_PRODUCT_NAME}`));
  assert.equal(isDevClient({ PF_CLIENT_DEV: '1' }), true);
});

test('dev-build.sh client hands the dev identity to both packaging paths and keeps the artifact names', () => {
  const script = readFileSync(new URL('../../../tools/dev-build.sh', import.meta.url), 'utf8');
  assert.match(script, /pkg_env=\([^)]*"PF_CLIENT_DEV=1"/);
  for (const command of ['mac', 'linux']) assert.ok(script.includes(`npm run package:${command}`), command);
  assert.ok(script.includes('delivered=Polyforge-$app_release-arm64'));
  for (const file of ['package-mac.mjs', 'package-linux.mjs']) {
    const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8');
    assert.match(source, /isDevClient\(process\.env\)/, file);
    assert.match(source, /identityArgs\(dev\)/, file);
  }
});


test('packaging validates channel and development app releases, rejecting other shapes', () => {
  assert.equal(validateAppRelease(undefined, false), undefined);
  assert.equal(validateAppRelease('0.3.0', false), '0.3.0');
  assert.equal(validateAppRelease('0.3.0-rc.5', false), '0.3.0-rc.5');
  assert.equal(validateAppRelease('0.3.0-dev.20261217.1', false), '0.3.0-dev.20261217.1');
  assert.equal(validateAppRelease('0.3.0-dev.20261217.1', true), '0.3.0-dev.20261217.1');
  assert.throws(() => validateAppRelease(undefined, true), /development version/);
  assert.throws(() => validateAppRelease('0.3.0', true), /development version/);
  assert.throws(() => validateAppRelease('0.3.0-dev.2026121.1', true), /development version/);
  for (const bad of ['v0.3.0', '0.3', '0.3.0-beta.1', '0.3.0-rc.5-extra']) {
    assert.throws(() => validateAppRelease(bad, false), /release version/, bad);
  }
});
