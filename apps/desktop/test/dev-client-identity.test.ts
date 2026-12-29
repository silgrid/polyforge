// carries: apps/desktop/scripts/client-identity.mjs, apps/desktop/scripts/package-mac.mjs,
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEV_APP_ID, DEV_PRODUCT_NAME, identityArgs, identityFor, isDevClient, validateAppRelease, windowsIdentity } from '../scripts/client-identity.mjs';
import { importOffer } from '../src/main/import-polyforge.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('the channel package keeps its appId, productName and Electron userData directory', () => {
  assert.deepEqual([pkg.build.appId, pkg.build.productName], ['dev.polyforge.client', 'Polyforge']);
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
  const args = identityArgs(true);
  assert.ok(args.includes(`--config.appId=${DEV_APP_ID}`));
  assert.ok(args.includes(`--config.productName=${DEV_PRODUCT_NAME}`));
  assert.ok(args.includes(`--config.extraMetadata.productName=${DEV_PRODUCT_NAME}`));
  assert.equal(isDevClient({ PF_CLIENT_DEV: '1' }), true);
});

test('dev-build.sh client hands the dev identity to every packaging path and keeps the artifact names', () => {
  const script = readFileSync(new URL('../../../tools/dev-build.sh', import.meta.url), 'utf8');
  assert.match(script, /pkg_env=\([^)]*"PF_CLIENT_DEV=1"/);
  for (const command of ['mac', 'linux', 'windows']) assert.ok(script.includes(`npm run package:${command}`), command);
  assert.ok(script.includes('delivered=Polyforge-$app_release-arm64'));
  for (const file of ['package-mac.mjs', 'package-linux.mjs']) {
    const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8');
    assert.match(source, /isDevClient\(process\.env\)/, file);
    assert.match(source, /identityArgs\(dev\)/, file);
  }
  const windows = readFileSync(new URL('../scripts/package-windows.mjs', import.meta.url), 'utf8');
  assert.match(windows, /isDevClient\(process\.env\)/);
  assert.match(windows, /identity = windowsIdentity\(dev, \{ name, build \}\)/);
});

test('neither Windows app is installed in a directory whose path begins with the other one\'s', () => {
  const names = [false, true].map(dev => windowsIdentity(dev, pkg).extraMetadata.name);
  assert.equal(names[0].startsWith(names[1]) || names[1].startsWith(names[0]), false, names.join(' '));
});

test('on Windows the development app offers to import what the released app has saved', async t => {
  const appData = mkdtempSync(join(tmpdir(), 'pf-windows-identity-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  // Electron names userData after productName, or after name without one.
  const userData = (dev: boolean) => {
    const { name, productName } = windowsIdentity(dev, pkg).extraMetadata;
    return join(appData, productName ?? name);
  };
  mkdirSync(userData(false));
  writeFileSync(join(userData(false), 'remote-workstations.json'), '{"schema":1,"workstations":[{}]}');
  assert.deepEqual(await importOffer({ appData, userData: userData(true), appName: DEV_PRODUCT_NAME }),
    { available: true, source: userData(false), hosts: 1 });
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
