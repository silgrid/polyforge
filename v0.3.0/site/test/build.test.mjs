// node --test site/test/build.test.mjs  (no network)
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build, BuildError } from '../build.mjs';
import { androidPayload, envelope, macPayload, makeKey } from './fixture.mjs';

const key = makeKey();
const tmp = () => mkdtempSync(join(tmpdir(), 'pf-site-build-'));
const run = (overrides = {}, options = {}) => {
  const dir = tmp();
  const env = options.envelopeText ?? envelope(options.key ?? key, macPayload(overrides), options.envelopeOptions);
  const androidEnvelopeText = options.android === undefined ? undefined
    : options.android === null ? undefined
      : typeof options.android === 'string' ? options.android : envelope(key, androidPayload(options.android));
  try { return { dir, result: build({ envelopeText: env, androidEnvelopeText, publicKeyPem: options.pem ?? key.publicPem, out: join(dir, 'out'), ...options.build }) }; }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
};
const rejects = (pattern, overrides, options) => assert.throws(() => run(overrides, options), error => error instanceof BuildError && pattern.test(error.message));

test('builds every page with values from the envelope', () => {
  const { dir, result } = run();
  const out = join(dir, 'out');
  const mac = macPayload();
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  // Download buttons use the stable "latest" URL (302 to the versioned file the live signed pointer names); the page
  // still shows the version, size and sha256 it was built from.
  assert.ok(index.includes('<a class="button primary" href="https://dl.polyforge.silgrid.ai/channels/dev/mac/latest" download>'), 'Mac button → latest');
  assert.ok(!index.includes(`href="https://dl.polyforge.silgrid.ai/channels/dev/mac/${mac.file}"`), 'no versioned link on the home page');
  assert.ok(index.includes(mac.file), 'the file name is still shown');
  assert.ok(index.includes(mac.sha256) && index.includes('344.1 MB') && index.includes('0.3.0-dev.25'));
  assert.ok(index.includes('curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh'));
  assert.ok(!/\{\{|https?:\/\/(?!dl\.polyforge|polyforge\.silgrid)/.test(index.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')), 'no unfilled placeholder, no foreign URL');
  const verify = readFileSync(join(out, 'verify/index.html'), 'utf8');
  assert.ok(verify.includes(result.keyId) && verify.includes(result.installerSha));
  const installer = readFileSync(join(out, 'install-mac.sh'), 'utf8');
  assert.equal(createHash('sha256').update(installer).digest('hex'), result.installerSha);
  for (const pin of [`PF_VERSION='${mac.version}'`, `PF_FILE='${mac.file}'`, `PF_SIZE='${mac.size}'`, `PF_SHA256='${mac.sha256}'`,
    "PF_DL='https://dl.polyforge.silgrid.ai'", "PF_CHANNEL='dev'", "PF_MIN_MACOS='14.0'", `PF_KEY_ID='${key.keyId}'`]) {
    assert.ok(installer.includes(pin), pin);
  }
  assert.ok(installer.includes(key.publicPem.trim()));
  assert.ok(installer.includes('sf_fetch()'), 'segfetch library inlined');
  assert.ok(!installer.includes('@@'));
  for (const line of readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [sum, name] = line.split('  ');
    assert.equal(createHash('sha256').update(readFileSync(join(out, name))).digest('hex'), sum, name);
  }
  rmSync(dir, { recursive: true });
});

test('refuses envelopes that do not verify or do not describe a mac app', () => {
  rejects(/signature does not verify/, {}, { envelopeText: JSON.stringify({ ...JSON.parse(envelope(key, macPayload())), signature: Buffer.alloc(64).toString('base64') }) });
  rejects(/signature does not verify/, {}, { key: makeKey(), envelopeOptions: { keyId: key.keyId } });
  rejects(/key "dev-0000000000000000" is not/, {}, { envelopeOptions: { keyId: 'dev-0000000000000000' } });
  rejects(/keys must be exactly/, {}, { envelopeText: JSON.stringify({ ...JSON.parse(envelope(key, macPayload())), extra: 1 }) });
  rejects(/bad kind/, { kind: 'android-apk' });
  rejects(/bad schema/, { schema: 1 });
  rejects(/bad channel/, { channel: 'stable' });
  rejects(/bad arch/, { arch: 'x64' });
  rejects(/bad file/, { file: '../evil.zip' });
  rejects(/bad file/, { file: 'a b.zip' });
  rejects(/bad size/, { size: 2 * 1024 ** 3 });
  rejects(/bad sha256/, { sha256: 'ABC' });
  rejects(/bad version/, { version: '0.3.0<script>' });
  rejects(/bad minMacOS/, { minMacOS: '14; rm' });
  rejects(/bad signing/, { signing: 'none' });
});

test('refuses bad options and a non-empty output directory', () => {
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' });
  rejects(/not Ed25519/, {}, { pem: rsa });
  rejects(/dl-origin/, {}, { build: { dl: 'http://dl.polyforge.silgrid.ai' } });
  rejects(/dl-origin/, {}, { build: { dl: 'https://dl.polyforge.silgrid.ai/' } });
  rejects(/site-origin/, {}, { build: { site: 'https://x.example/?a' } });
  const dir = tmp();
  mkdirSync(join(dir, 'out'));
  writeFileSync(join(dir, 'out', 'old'), '');
  assert.throws(() => build({ envelopeText: envelope(key, macPayload()), publicKeyPem: key.publicPem, out: join(dir, 'out') }), /not empty/);
  rmSync(dir, { recursive: true });
});

test('the /verify/ commands verify a real envelope with OpenSSL 3', () => {
  const { dir, result } = run();
  const html = readFileSync(join(dir, 'out', 'verify/index.html'), 'utf8');
  const block = html.split('2. 校验签名清单')[1].match(/<pre><code>([\s\S]*?)<\/code><\/pre>/)[1]
    .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
  const work = join(dir, 'w');
  mkdirSync(work);
  writeFileSync(join(work, 'manifest-0.3.0-dev.25.json'), envelope(key, macPayload()));
  writeFileSync(join(work, 'dev.pem'), key.publicPem);
  const script = block.split('\n').filter(line => !line.startsWith('curl ')).join('\n');
  const shasum = 'shasum() { sha256sum; }\n'; // Linux CI may lack perl shasum; same output format
  const output = execFileSync('sh', ['-c', shasum + script], { cwd: work, encoding: 'utf8' });
  assert.ok(output.includes(`${result.fingerprint}  -`), output);
  assert.ok(output.includes('Signature Verified Successfully'), output);
  assert.ok(output.includes(`"sha256":"${macPayload().sha256}"`), output);
  rmSync(dir, { recursive: true });
});

test('stable section says it is not out yet; dev section lists the Mac app and, given its envelope, the Android APK', () => {
  const { dir, result } = run({}, { android: {} });
  const out = join(dir, 'out');
  const apk = androidPayload();
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  const stable = index.split('id="stable"')[1].split('id="dev"')[0];
  assert.ok(stable.includes('正式版尚未发布，可先使用开发版'), stable);
  const dev = index.split('id="dev"')[1];
  assert.ok(dev.includes(macPayload().sha256) && dev.includes('curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh'));
  assert.ok(dev.includes('<a class="button primary" href="https://dl.polyforge.silgrid.ai/channels/dev/android/latest" download>'), 'APK button → latest');
  assert.ok(dev.includes(apk.file) && !dev.includes(`href="https://dl.polyforge.silgrid.ai/channels/dev/android/${apk.file}"`), 'APK file name shown, no versioned link');
  assert.ok(dev.includes(apk.sha256) && dev.includes('11.5 MB') && dev.includes('0.3.0-s0') && dev.includes('Android 8.0'), 'APK version, size, sha256, min Android');
  assert.ok(!/\{\{/.test(index), 'no unfilled placeholder');
  assert.ok(!dev.includes('可行性测试版'), 'the APK is the real app, not the feasibility test');
  assert.ok(dev.includes('内置 Tailscale') && dev.includes('扫码配对') && dev.includes('覆盖安装'), 'Android card copy: embedded Tailscale, QR pairing, install over');
  assert.ok(dev.includes('debug 签名') && dev.includes('先卸载'), 'debug-signed APK: release-signed builds need uninstall first');
  const verify = readFileSync(join(out, 'verify/index.html'), 'utf8');
  assert.ok(verify.includes(apk.sha256) && verify.includes(`channels/dev/android/manifest-${apk.version}.json`) && verify.includes(apk.certSha256));
  assert.ok(verify.includes(`href="https://dl.polyforge.silgrid.ai/channels/dev/android/${apk.file}"`), '/verify/ keeps the versioned file it describes');
  assert.equal(result.android.version, apk.version);
  rmSync(dir, { recursive: true });
  const released = run({}, { android: { signing: 'release' } });
  const releasedDev = readFileSync(join(released.dir, 'out', 'index.html'), 'utf8').split('id="dev"')[1];
  assert.ok(releasedDev.includes('内置 Tailscale') && !releasedDev.includes('debug 签名') && !releasedDev.includes('先卸载'), 'no uninstall note for a release-signed APK');
  rmSync(released.dir, { recursive: true });
  const without = run();
  const plain = readFileSync(join(without.dir, 'out', 'index.html'), 'utf8');
  assert.ok(plain.includes('Android 版尚未发布') && !plain.includes('/android/'));
  assert.ok(!readFileSync(join(without.dir, 'out', 'verify/index.html'), 'utf8').includes('/android/'));
  rmSync(without.dir, { recursive: true });
});

test('refuses Android envelopes that do not verify or do not describe an APK', () => {
  rejects(/android envelope: signature does not verify/, {}, { android: JSON.stringify({ ...JSON.parse(envelope(key, androidPayload())), signature: Buffer.alloc(64).toString('base64') }) });
  rejects(/android payload: bad kind/, {}, { android: { kind: 'mac-app' } });
  rejects(/android payload: bad channel/, {}, { android: { channel: 'stable' } });
  rejects(/android payload: bad file/, {}, { android: { file: 'x.zip' } });
  rejects(/android payload: bad file/, {}, { android: { file: '../a.apk' } });
  rejects(/android payload: bad versionCode/, {}, { android: { versionCode: '1' } });
  rejects(/android payload: bad minSdk/, {}, { android: { minSdk: 0 } });
  rejects(/android payload: bad sha256/, {}, { android: { sha256: 'x' } });
  rejects(/android payload: bad versionName/, {}, { android: { versionName: '<b>' } });
});
