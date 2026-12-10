// node --test site/test/build.test.mjs  (no network)
import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build, BuildError, DOCS, linuxCommand, PRIMARY } from '../build.mjs';
import { exportKit, KIT_DIR, KIT_SITE_ORIGIN, kitPath, kitUrl } from '../../workstation/migrate-v02/kit.mjs';
import { androidPayload, envelope, installerPayload, macPayload, makeKey } from './fixture.mjs';

const key = makeKey();
const tmp = () => mkdtempSync(join(tmpdir(), 'pf-site-build-'));
const run = (overrides = {}, options = {}) => {
  const dir = tmp();
  const env = options.envelopeText ?? envelope(options.key ?? key, macPayload(overrides), options.envelopeOptions);
  const androidEnvelopeText = options.android === undefined ? undefined
    : options.android === null ? undefined
      : typeof options.android === 'string' ? options.android : envelope(key, androidPayload(options.android));
  // The dev channel as the primary one: the page's full grid and the hero follow it (the default primary: its own test).
  const channels = { dev: { envelopeText: env, androidEnvelopeText }, ...options.channels };
  try { return { dir, result: build({ channels, primary: 'dev', publicKeyPem: options.pem ?? key.publicPem, out: join(dir, 'out'), ...options.build }) }; }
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
  assert.match(index, /<div class="actions" data-dev-channel hidden>/);
  assert.match(index, /<section id="dev" class="panel panel-dev" data-dev-channel hidden/);
  assert.ok(!index.includes('id="ch-dev" value="dev" checked'), 'no hidden dev default selection');
  assert.ok(!index.includes('可先使用开发版'), 'no prompt to pick hidden dev');
  assert.ok(index.includes(mac.sha256) && index.includes('344.1 MB') && index.includes('0.3.0-dev.25'));
  assert.ok(index.includes('curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh'));
  assert.ok(!/\{\{|https?:\/\/(?!dl\.polyforge|polyforge\.silgrid|github\.com\/silgrid\/polyforge(?:"|\/blob\/))/.test(index.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')), 'no unfilled placeholder, no foreign URL');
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
  assert.ok(result.files.includes('dev-channel.js'));
  assert.ok(!result.files.includes('dev-channel-hashes'), 'VM list is not a build artifact');
  for (const line of readFileSync(join(out, 'SHA256SUMS'), 'utf8').trim().split('\n')) {
    const [sum, name] = line.split('  ');
    assert.equal(createHash('sha256').update(readFileSync(join(out, name))).digest('hex'), sum, name);
  }
  rmSync(dir, { recursive: true });
});

test('publishes the export skill the hosts of this tree name: its bytes at export-v02/<sha256>.tar under the public site', () => {
  const { dir, result } = run();
  const out = join(dir, 'out');
  const kit = exportKit(new URL('../../workstation/migrate-v02', import.meta.url).pathname);
  const path = kitPath(kit.sha256);
  assert.equal(path, `export-v02/${kit.sha256}.tar`);
  assert.deepEqual(result.files.filter(name => name.startsWith(`${KIT_DIR}/`)), [path]);
  const published = readFileSync(join(out, path));
  assert.ok(published.equals(kit.bytes));
  assert.equal(createHash('sha256').update(published).digest('hex'), kit.sha256);
  assert.ok(readFileSync(join(out, 'SHA256SUMS'), 'utf8').includes(`${kit.sha256}  ${path}\n`));
  // The address a host's 「数据迁移」 prompt names (import-v02-upload.ts kitInfo) is this file on the public site.
  const source = readFileSync(new URL('../build.mjs', import.meta.url), 'utf8');
  assert.ok(source.includes(`site = '${KIT_SITE_ORIGIN}'`), 'the build\'s default site origin is the one the hosts name');
  assert.equal(kitUrl(kit.sha256), `${KIT_SITE_ORIGIN}/${path}`);
  // GNU tar unpacks the skill directory a skills directory takes.
  const unpacked = join(dir, 'unpacked');
  mkdirSync(unpacked);
  execFileSync('tar', ['-xf', join(out, path), '-C', unpacked]);
  assert.deepEqual(readdirSync(join(unpacked, 'export-v02')).sort(), ['SKILL.md', 'export-v02.mjs']);
  rmSync(dir, { recursive: true });
});

test('VM list is outside the published site tree and the stage only publishes built files', () => {
  const stage = readFileSync(new URL('../../../tools/release/vm/lib/stage.mjs', import.meta.url), 'utf8');
  const caddy = readFileSync(new URL('../../../tools/release/vm/files/Caddyfile.tmpl', import.meta.url), 'utf8');
  assert.match(stage, /for \(const full of listFiles\(join\(temp, 'site'\)\)\)/);
  assert.match(stage, /const gone = Object\.keys\(live\)\.filter\(p => !\(p in built\)\)/);
  assert.match(stage, /`site\/\$\{path\}`/);
  assert.match(caddy, /root \* \/etc\/polyforge\/site/);
  assert.match(caddy, /@dev_hashes path \/dev-channel-hashes/);
  assert.ok(!caddy.includes('root * /srv/polyforge/site/dev-channel-hashes'));
});

test('refuses envelopes that do not verify or do not describe a mac app', () => {
  rejects(/signature does not verify/, {}, { envelopeText: JSON.stringify({ ...JSON.parse(envelope(key, macPayload())), signature: Buffer.alloc(64).toString('base64') }) });
  rejects(/signature does not verify/, {}, { key: makeKey(), envelopeOptions: { keyId: key.keyId } });
  rejects(/envelope: key dev-0000000000000000 is not this public key/, {}, { envelopeOptions: { keyId: 'dev-0000000000000000' } });
  rejects(/envelope: must have exactly key, payload, signature/, {}, { envelopeText: JSON.stringify({ ...JSON.parse(envelope(key, macPayload())), extra: 1 }) });
  rejects(/bad kind/, { kind: 'android-apk' });
  rejects(/bad schema/, { schema: 1 });
  rejects(/bad channel/, { channel: 'rc' });
  rejects(/bad arch/, { arch: 'x64' });
  rejects(/bad file/, { file: '../evil.zip' });
  rejects(/bad file/, { file: 'a b.zip' });
  rejects(/bad size/, { size: 2 * 1024 ** 3 });
  rejects(/bad sha256/, { sha256: 'ABC' });
  rejects(/envelope: Payload version is missing or invalid/, { version: '0.3.0<script>' });
  rejects(/payload: bad version/, { version: '0.3.0-rc' });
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
  assert.throws(() => build({ channels: { rc: { envelopeText: envelope(key, macPayload({ channel: 'rc' })) } }, publicKeyPem: key.publicPem, out: join(dir, 'out') }), /not empty/);
  rmSync(dir, { recursive: true });
});

test('the /verify/ commands verify a real envelope with OpenSSL 3', () => {
  const { dir, result } = run();
  const html = readFileSync(join(dir, 'out', 'verify/index.html'), 'utf8');
  const block = html.split('校验签名清单')[1].match(/<pre><code>([\s\S]*?)<\/code><\/pre>/)[1]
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

test('channels without a mac envelope say they are not out yet; the primary section lists the Mac app and, given its envelope, the Android APK', () => {
  const { dir, result } = run({}, { android: {} });
  const out = join(dir, 'out');
  const apk = androidPayload();
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  for (const [ch, label] of [['release', '正式版'], ['rc', '预览版']]) {
    const panel = index.split(`<section id="${ch}"`)[1].split('</section>')[0];
    assert.ok(panel.includes(`${label}尚未发布。`) && !panel.includes('for="ch-dev"'), panel);
  }
  const dev = index.split('id="dev"')[1].split('<section id="release"')[0];
  assert.ok(dev.includes(macPayload().sha256) && dev.includes('curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh'));
  assert.ok(dev.includes('<a class="button primary" href="https://dl.polyforge.silgrid.ai/channels/dev/android/latest" download>'), 'APK button → latest');
  assert.ok(dev.includes(apk.file) && !dev.includes(`href="https://dl.polyforge.silgrid.ai/channels/dev/android/${apk.file}"`), 'APK file name shown, no versioned link');
  assert.ok(dev.includes(apk.sha256) && dev.includes('11.5 MB') && dev.includes('0.3.0-s0') && dev.includes('Android 8.0'), 'APK version, size, sha256, min Android');
  assert.ok(!/\{\{/.test(index), 'no unfilled placeholder');
  assert.ok(!dev.includes('可行性测试版'), 'the APK is the real app, not the feasibility test');
  assert.ok(dev.includes('内置 Tailscale') && dev.includes('扫码配对') && dev.includes('可覆盖旧版'), 'Android card copy: embedded Tailscale, QR pairing, install over');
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

test('one section per channel: rc is the primary one by default; every channel with a mac envelope gets its own pinned install script', () => {
  assert.equal(PRIMARY, 'rc');
  const dir = tmp();
  const out = join(dir, 'out');
  const dmg = { file: 'Polyforge-0.3.0-rc.5.dev.1-arm64.dmg', size: 345678901, sha256: 'd4'.repeat(32) };
  const rc = macPayload({ channel: 'rc', version: '0.3.0-rc.4', file: 'Polyforge-0.3.0-rc.4-arm64.zip', sha256: 'c4'.repeat(32) });
  const dev = macPayload({ channel: 'dev', version: '0.3.0-rc.5.dev.1', file: 'Polyforge-0.3.0-rc.5.dev.1-arm64.zip', sha256: 'e5'.repeat(32), dmg });
  const devApk = androidPayload({ channel: 'dev', version: '0.3.0-rc.5.dev.1' });
  const result = build({ channels: { rc: { envelopeText: envelope(key, rc) }, dev: { envelopeText: envelope(key, dev), androidEnvelopeText: envelope(key, devApk) } },
    publicKeyPem: key.publicPem, out });
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  // The switch lists release, rc, dev in that order with rc checked; the hero and the full grid follow rc.
  assert.deepEqual([...index.matchAll(/<input type="radio" name="channel" id="ch-(\w+)" value="\w+"( checked)?>/g)].map(m => m[1] + (m[2] ? '*' : '')), ['release', 'rc*', 'dev']);
  assert.match(index, /<label class="ch-tab" data-dev-channel hidden><input[^>]+id="ch-dev"/);
  assert.match(index, /<section id="dev" data-dev-channel hidden/);
  assert.ok(!index.includes('dev-channel-hashes') && !index.includes('#key='));
  assert.match(index, /<a class="button primary big" href="https:\/\/dl\.polyforge\.silgrid\.ai\/channels\/rc\/mac\/latest" download>/);
  assert.ok(index.includes('预览版（rc 频道） 0.3.0-rc.4'), 'eyebrow names the primary channel and its version');
  const panel = ch => index.split(`<section id="${ch}"`)[1].split('</section>')[0];
  assert.ok(panel('rc').includes('id="platforms"') && panel('rc').includes(rc.sha256));
  assert.ok(panel('release').includes('正式版尚未发布，可先使用预览版') && panel('release').includes('for="ch-rc"'));
  const d = panel('dev');
  assert.ok(d.includes('开发版（dev 频道）') && d.includes('更新快，可能不稳定'));
  assert.ok(d.includes('<a class="button primary" href="https://dl.polyforge.silgrid.ai/channels/dev/mac/latest.dmg" download>'), 'dev Mac → its latest.dmg');
  assert.ok(d.includes('href="https://dl.polyforge.silgrid.ai/channels/dev/mac/latest" download>zip 包'), 'dev zip → its latest');
  assert.ok(d.includes('<a class="button primary" href="https://dl.polyforge.silgrid.ai/channels/dev/android/latest" download>'), 'dev APK → its latest');
  assert.ok(d.includes('curl -fsSL https://polyforge.silgrid.ai/install-mac-dev.sh | sh') && d.includes('0.3.0-rc.5.dev.1'));
  assert.equal(new Set([...index.matchAll(/ id="([^"]+)"/g)].map(m => m[1])).size, [...index.matchAll(/ id="([^"]+)"/g)].length, 'ids are unique');
  // install-mac.sh is the primary channel's script; each channel with a mac envelope has install-mac-<channel>.sh.
  const script = name => readFileSync(join(out, name), 'utf8');
  assert.deepEqual(result.files.filter(f => f.startsWith('install-mac')).sort(), ['install-mac-dev.sh', 'install-mac-rc.sh', 'install-mac.sh']);
  assert.equal(script('install-mac.sh'), script('install-mac-rc.sh'));
  assert.ok(script('install-mac-rc.sh').includes("PF_CHANNEL='rc'") && script('install-mac-rc.sh').includes(`PF_SHA256='${rc.sha256}'`));
  assert.ok(script('install-mac-dev.sh').includes("PF_CHANNEL='dev'") && script('install-mac-dev.sh').includes(`PF_VERSION='${dev.version}'`));
  for (const name of ['install-mac-rc.sh', 'install-mac-dev.sh']) assert.ok(script(name).includes(`PF_KEY_ID='${key.keyId}'`), `${name}: the one dev key`);
  const verify = readFileSync(join(out, 'verify/index.html'), 'utf8');
  assert.ok(verify.includes('Mac 版 0.3.0-rc.4（rc 频道）') && verify.includes('https://dl.polyforge.silgrid.ai/keys/dev.pem'));
  assert.ok(verify.includes(result.installerShas.dev) && verify.includes('href="/install-mac-dev.sh"'));
  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
  assert.ok(sums.includes('  install-mac-dev.sh') && sums.includes('  install-mac-rc.sh'));
  rmSync(dir, { recursive: true });
});

test('refuses a page without the primary channel, an unknown channel, or an envelope of another channel', () => {
  const dir = tmp();
  const env = (channel, extra) => ({ envelopeText: envelope(key, macPayload({ channel, ...extra })) });
  const attempt = channels => () => build({ channels, publicKeyPem: key.publicPem, out: join(dir, 'out') });
  assert.throws(attempt({ dev: env('dev') }), /primary channel rc: no mac envelope/);
  assert.throws(attempt({ rc: env('rc'), stable: env('stable') }), /channel stable: not one of release, rc, dev/);
  assert.throws(attempt({ rc: env('rc'), dev: env('rc') }), /bad channel/);
  assert.throws(attempt({ rc: env('rc', { version: '0.3.0-rc.4.dev.0' }) }), /bad version/);
  rmSync(dir, { recursive: true });
});

test('refuses Android envelopes that do not verify or do not describe an APK', () => {
  rejects(/android envelope: signature does not verify/, {}, { android: JSON.stringify({ ...JSON.parse(envelope(key, androidPayload())), signature: Buffer.alloc(64).toString('base64') }) });
  rejects(/android payload: bad kind/, {}, { android: { kind: 'mac-app' } });
  rejects(/android payload: bad channel/, {}, { android: { channel: 'rc' } });
  rejects(/android payload: bad file/, {}, { android: { file: 'x.zip' } });
  rejects(/android payload: bad file/, {}, { android: { file: '../a.apk' } });
  rejects(/android payload: bad versionCode/, {}, { android: { versionCode: '1' } });
  rejects(/android payload: bad minSdk/, {}, { android: { minSdk: 0 } });
  rejects(/android payload: bad sha256/, {}, { android: { sha256: 'x' } });
  rejects(/android payload: bad versionName/, {}, { android: { versionName: '<b>' } });
});

// Visible text without tags and whitespace (SITE3 length rules count characters this way).
const plain = html => html.replace(/<[^>]+>/g, '').replace(/&[a-z]+;|&#\d+;/g, 'x').replace(/\s+/g, '');

test('home page: structure, concise copy (owner 12-03), secondary download details folded into <details>', () => {
  const { dir } = run({}, { android: {} });
  const out = join(dir, 'out');
  const mac = macPayload();
  const apk = androidPayload();
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  assert.equal(readFileSync(join(out, 'style.css'), 'utf8'), readFileSync(new URL('../src/style.css', import.meta.url), 'utf8'));
  assert.ok(!index.includes('data-design'), 'one design only');
  for (const page of [index, readFileSync(join(out, 'verify/index.html'), 'utf8'), readFileSync(join(out, '404.html'), 'utf8')]) assert.ok(!/\{\{/.test(page), 'no unfilled placeholder');
  assert.ok(!/https?:\/\/(?!dl\.polyforge|polyforge\.silgrid|github\.com\/silgrid\/polyforge(?:"|\/blob\/))/.test(index.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')), 'no foreign URL');
  assert.ok(!/<script(?![^>]*src="\/(?:copy|dev-channel)\.js")/.test(index) && !/\son[a-z]+=/.test(index), 'no inline script or handler (CSP)');
  assert.ok(readFileSync(join(out, 'favicon.svg'), 'utf8').startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  // The first download link is the hero 「下载 Mac 版」 → stable latest URL; both install commands are copyable.
  assert.match(index, /<a class="button primary big" href="https:\/\/dl\.polyforge\.silgrid\.ai\/channels\/dev\/mac\/latest" download>/);
  assert.equal(index.indexOf(' download>'), index.indexOf('mac/latest" download>') + 'mac/latest"'.length);
  for (const id of ['install-cmd', 'install-cmd-mac']) {
    assert.ok(index.includes(`<code id="${id}">curl -fsSL https://polyforge.silgrid.ai/install-mac.sh | sh</code>`) && index.includes(`data-copy="${id}"`), id);
  }
  // Owner positioning (12-05): three ways to use it — solo, team, a cloud agent army — on one standard workflow; then the
  // workflow, project progress, the pillars.
  const order = ['id="hero-title"', 'id="modes"', 'id="how"', 'id="progress"', 'id="features"', 'id="download"'].map(m => index.indexOf(m));
  assert.ok(order.every((v, i) => v > 0 && (i === 0 || v > order[i - 1])), `section order ${order}`);
  assert.ok(index.includes('<title>Polyforge — 按标准工作流，和智能体一起开发（单人 · 团队 · 云端）</title>'), 'title');
  assert.equal(plain(index.match(/<h1 id="hero-title">([\s\S]*?)<\/h1>/)[1]), '一个人、一个团队，或一支云端智能体军团');
  assert.ok(index.includes('<p class="lead">都按同一套标准工作流，和智能体一起交付。</p>'), 'hero sub-line');
  assert.ok(index.includes('<a class="button big" href="#modes">看看三种用法</a>'), 'hero second button → the three modes');
  assert.ok(index.includes('<h2 id="features-title">每个部分，都是为了让工作按流程推进</h2>') && !index.includes('让团队按流程协作'), 'features title fits every mode');
  assert.ok(index.includes('多智能体协作平台') && !index.includes('团队级') && index.includes('class="wf wf-wide"') && index.includes('class="wf wf-tall"'));
  assert.ok(index.includes('随时看清个人和团队的项目进度') && ['排队中', '运行中', '搁置', '已完成'].every(s => index.includes(s)));
  for (const name of ['团队记忆', 'Harness', '内置 AIHub', '团队 AIHub', '主机', '本机', '远程主机', '「AIHub · 项目」', 'Tailscale', 'iPhone', 'Android']) assert.ok(index.includes(name), name);

  // Length rules: hero = headline + one sub-line ≤ 40; section leads ≤ 35; bullets ≤ 18, at most 3 per list; feature cards one line ≤ 28.
  const hero = index.split('class="hero-copy"')[1].split('class="actions"')[0];
  const subs = [...hero.matchAll(/<p class="lead">([\s\S]*?)<\/p>/g)].map(m => plain(m[1]));
  assert.equal(subs.length, 1, 'one hero sub-line');
  assert.ok(subs[0].length <= 40, `hero sub-line ${subs[0].length} chars: ${subs[0]}`);
  assert.equal((hero.match(/<p[\s>]/g) ?? []).length, 2, 'hero copy: eyebrow + sub-line only before the actions');
  for (const section of index.split('<section ').slice(1)) {
    const leads = [...section.matchAll(/<p class="section-lead">([\s\S]*?)<\/p>/g)].map(m => plain(m[1]));
    assert.ok(leads.length <= 1, 'at most one lead per section');
    for (const lead of leads) assert.ok(lead.length <= 35, `lead ${lead.length}: ${lead}`);
  }
  const main = index.split('id="download"')[0];
  for (const [, list] of main.matchAll(/<ul class="(?:how-points|ticks)">([\s\S]*?)<\/ul>/g)) {
    const items = [...list.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(m => plain(m[1]));
    assert.ok(items.length <= 3, `list of ${items.length}`);
    for (const item of items) assert.ok(item.length <= 18, `bullet ${item.length}: ${item}`);
  }
  // Feature cards (owner 12-03, SITE6): six, 「工作流」 first; icon and title side by side in one .f-head row; one description
  // of one to two lines (≤ 40 characters: two lines in a 3-column card at 1100–1440 px; smoke.mjs measures it).
  const cards = [...index.matchAll(/<article class="feature">([\s\S]*?)<\/article>/g)].map(m => m[1]);
  assert.equal(cards.length, 6);
  assert.deepEqual(cards.map(card => plain(card.match(/<h3>([\s\S]*?)<\/h3>/)[1])),
    ['工作流', '团队记忆', '多种Harness', '内置AIHub与团队AIHub', '主机：本机与远程主机', '随处参与：应用、浏览器、手机']);
  for (const card of cards) {
    assert.match(card, /^\s*<div class="f-head">\s*<svg class="f-icon"[^>]*>[\s\S]*?<\/svg>\s*<h3>[^<]+<\/h3>\s*<\/div>\s*<p>[^<]+<\/p>\s*$/, card);
    const lines = [...card.matchAll(/<p(?:\s[^>]*)?>([\s\S]*?)<\/p>/g)].map(m => plain(m[1]));
    assert.equal(lines.length, 1, card);
    assert.ok(lines[0].length >= 28 && lines[0].length <= 40, `card ${lines[0].length}: ${lines[0]}`);
  }
  assert.ok(cards[0].includes('关键节点由人审批') && cards[0].includes('可在工作空间里定义团队自己的工作流') && !/编辑器|可视化/.test(cards[0]), 'workflow card');
  assert.ok(cards[1].includes('每一步读取项目记忆') && cards[1].includes('裁定'), 'memory card');

  // Download: Mac and Android fold their secondary facts into one native <details>「详细信息」; the primary facts stay outside.
  const dev = index.split('id="dev"')[1];
  const platformCards = Object.fromEntries([...dev.matchAll(/<article id="(\w+)" class="platform[^"]*">([\s\S]*?)<\/article>/g)].map(m => [m[1], m[2]]));
  assert.deepEqual(Object.keys(platformCards), ['mac', 'windows', 'linux', 'android', 'iphone']);
  const details = {};
  for (const [id, card] of Object.entries(platformCards)) {
    const found = [...card.matchAll(/<details class="more">\s*<summary>详细信息<\/summary>([\s\S]*?)<\/details>/g)];
    assert.equal(found.length, id === 'mac' || id === 'android' ? 1 : 0, `${id}: 详细信息 count`);
    if (!found.length) continue;
    details[id] = found[0][1];
    platformCards[id] = card.replace(found[0][0], '');
  }
  assert.ok(!dev.includes('<details open'), 'details start closed');
  assert.ok(details.mac.includes(mac.sha256) && !platformCards.mac.includes(mac.sha256), 'Mac sha256 inside details');
  assert.ok(details.android.includes(apk.sha256) && !platformCards.android.includes(apk.sha256), 'APK sha256 inside details');
  assert.ok(platformCards.mac.includes(mac.version) && platformCards.mac.includes('344.1 MB') && platformCards.mac.includes('data-copy="install-cmd-mac"') && platformCards.mac.includes('mac/latest" download>'));
  assert.ok(platformCards.android.includes('11.5 MB') && platformCards.android.includes('android/latest" download>'));
  rmSync(dir, { recursive: true });
  assert.ok(index.includes('href="/verify/"') && ['release', 'rc', 'dev'].every(ch => index.includes(`id="ch-${ch}"`)) && !index.includes('stable'), 'verify link and channel switch kept');
});

// GitHub's heading anchor: lower case, punctuation dropped (full-width too), spaces to hyphens.
const githubSlug = heading => heading.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');

test('「三种用法」 (owner 12-05): three mode cards, each with 「怎么开始」 links to a page anchor or a real doc heading', () => {
  const { dir } = run();
  const index = readFileSync(join(dir, 'out', 'index.html'), 'utf8');
  rmSync(dir, { recursive: true });
  const modes = index.split('<section id="modes"')[1].split('</section>')[0];
  assert.equal(plain(modes.match(/<h2 id="modes-title">([\s\S]*?)<\/h2>/)[1]), '三种用法');
  const cards = [...modes.matchAll(/<article class="mode">([\s\S]*?)<\/article>/g)].map(m => m[1]);
  assert.deepEqual(cards.map(card => plain(card.match(/<h3>([\s\S]*?)<\/h3>/)[1])), ['单人使用', '团队协作', '云端智能体军团']);
  assert.deepEqual(cards.map(card => plain(card.match(/<\/div>\s*<p>([\s\S]*?)<\/p>/)[1])), [
    '装在自己的Mac或一台Linux主机上，用主机自带的AIHub：个人项目、工单和记忆都留在本机，不需要服务器。',
    '连上团队AIHub，工单、记忆和团队消息全员共享；按标准工作流分工、审批，手机上也能回答提问。',
    '在多台云主机上同时开工：用Mac或手机统一管理多台主机，多张工单并行交给智能体执行，人只在关键节点审批。',
  ]);
  assert.ok(!modes.includes('规划中'), 'the planned public-cloud line stays out (owner 12-05)');
  const links = cards.map(card => {
    const start = card.split('<div class="mode-start">')[1];
    assert.equal(plain(start.match(/<p>([\s\S]*?)<\/p>/)[1]), '怎么开始');
    return [...start.matchAll(/<a href="([^"]+)"([^>]*)>([^<]+)<\/a>/g)].map(m => [m[3], m[1], m[2]]);
  });
  const newTab = ' target="_blank" rel="noopener noreferrer"';
  assert.deepEqual(links, [
    [['下载 Mac 版', '#download', ''], ['在 Linux 主机上安装', '#platforms', '']],
    [['部署团队 AIHub', `${DOCS}/install.md#the-shared-team-aihub`, newTab]],
    [['在云主机上安装', '#platforms', ''], ['连接远程主机', `${DOCS}/zh/getting-started.md#3-可选添加-linux-远程主机`, newTab]],
  ]);
  for (const [label, href] of links.flat()) {
    if (href.startsWith('#')) { assert.ok(index.includes(`id="${href.slice(1)}"`), `${label}: ${href} on the page`); continue; }
    // DOCS is the public repo's docs/ tree; the link must name a doc of this repo and one of its headings.
    assert.ok(href.startsWith(`${DOCS}/`), href);
    const [path, anchor] = href.slice(DOCS.length + 1).split('#');
    const doc = readFileSync(new URL(`../../../docs/${path}`, import.meta.url), 'utf8');
    const anchors = [...doc.matchAll(/^#{1,6} (.+)$/gm)].map(m => githubSlug(m[1]));
    assert.ok(anchors.includes(anchor), `${label}: docs/${path} has no heading #${anchor} (${anchors.join(', ')})`);
  }
});

test('no page says 工作站, 客户端, 宿主机 or Cell (the app pages\' banned words)', () => {
  const { dir } = run({ dmg: { file: 'Polyforge-0.3.0-dev.25-arm64.dmg', size: 345678901, sha256: 'd3'.repeat(32) } }, { android: { minHost: '0.3.0-dev.26' } });
  for (const name of ['index.html', 'verify/index.html', '404.html']) {
    const html = readFileSync(join(dir, 'out', name), 'utf8');
    for (const word of ['工作站', '客户端', '宿主机', 'Cell']) assert.ok(!html.includes(word), `${name} says ${word}`);
  }
  rmSync(dir, { recursive: true });
});

// Step width in Chinese characters (owner 12-03, SITE4): CJK counts 1, ASCII letters/digits ½; spaces, punctuation, arrows
// and <code> spans (commands, file names) do not count.
const stepWidth = html => {
  let w = 0;
  for (const ch of html.replace(/<code[^>]*>[\s\S]*?<\/code>/g, '').replace(/<[^>]+>/g, '').replace(/&[a-z]+;|&#\d+;/g, '')) {
    if (!/[\p{P}\p{S}\s]/u.test(ch)) w += /[\x00-\x7f]/.test(ch) ? 0.5 : 1;
  }
  return w;
};
const stepLists = html => [...html.matchAll(/<ol class="steps[^"]*">([\s\S]*?)<\/ol>/g)].map(m => [...m[1].matchAll(/<li>([\s\S]*?)<\/li>/g)].map(l => l[1]));
const checkSteps = (lists, where) => {
  assert.ok(lists.length >= 1, `${where}: numbered steps`);
  for (const items of lists) {
    assert.ok(items.length >= 1 && items.length <= 6, `${where}: ${items.length} steps`);
    for (const item of items) assert.ok(stepWidth(item) <= 20, `${where}: step ${stepWidth(item)} wide: ${plain(item)}`);
  }
};
const factList = html => Object.fromEntries([...html.matchAll(/<dt>([\s\S]*?)<\/dt><dd>([\s\S]*?)<\/dd>/g)].map(m => [m[1], m[2]]));

test('procedures are numbered steps, notes are one short line, facts are a key/value list (owner 12-03)', () => {
  const { dir } = run({}, { android: {} });
  const index = readFileSync(join(dir, 'out', 'index.html'), 'utf8');
  const mac = macPayload();
  const apk = androidPayload();
  const cards = Object.fromEntries([...index.split('id="dev"')[1].matchAll(/<article id="(\w+)" class="platform[^"]*">([\s\S]*?)<\/article>/g)].map(m => [m[1], m[2]]));
  const steps = Object.fromEntries(Object.entries(cards).map(([id, card]) => [id, stepLists(card)]));
  for (const [id, lists] of Object.entries(steps)) if (id !== 'windows' && id !== 'linux') checkSteps(lists, id);
  // No prose paragraphs left in the download cards: only step lists, short notes, labels and key/value lists.
  for (const [id, card] of Object.entries(cards)) {
    for (const [, cls, body] of card.matchAll(/<p(?: class="([^"]*)")?>([\s\S]*?)<\/p>/g)) {
      assert.ok(stepWidth(body) <= 24, `${id}: <p class="${cls}"> ${stepWidth(body)} wide: ${plain(body)}`);
    }
    assert.ok(!/<ul\b/.test(card), `${id}: no bullet prose`);
  }
  const text = lists => lists.flat().map(plain).join('|');
  // Mac: the curl install, then the first open of a browser download (ad-hoc only).
  assert.equal(steps.mac.length, 2);
  assert.ok(text([steps.mac[0]]).includes('sha256') && text([steps.mac[0]]).includes('「应用程序」') && text([steps.mac[0]]).includes('断网'));
  assert.ok(text([steps.mac[1]]).includes('按住Control点按') && cards.mac.includes('系统设置 → 隐私与安全性 → 「仍要打开」'));
  assert.ok(cards.mac.includes('<code>sh -s -- --dry-run</code>') && cards.mac.includes('href="/install-mac.sh"'));
  // Android: owner's six steps.
  assert.equal(steps.android[0].length, 6);
  assert.ok(cards.android.includes('<li>在主机「设置 → 对外访问 → 手机」点「添加手机」</li>') && cards.android.includes('「安装未知应用」'));
  assert.ok(cards.android.includes('<p class="note">debug 签名：正式签名版需先卸载此版再装</p>'));
  // iPhone (SITE6, owner 12-03): browser pairing of the PWA lane (dev.27 hosts), labels as in the host page UI
  // (SettingsRemote, SettingsDevices 「添加手机」, PairLanding 「登录此浏览器」, InstallGuide 「添加到主屏幕」), one fallback line.
  assert.deepEqual(steps.iphone, [[
    '主机开启「设置 → 主机 → 对外访问」',
    'iPhone 装 Tailscale，登录同一 tailnet',
    '在主机「对外访问 → 手机」点「添加手机」',
    '相机扫码，在 Safari 点「登录此浏览器」',
    '点「添加到主屏幕」，再粘贴新配对链接登录',
  ]]);
  assert.deepEqual([...cards.iphone.matchAll(/<p class="note">([\s\S]*?)<\/p>/g)].map(m => m[1]), ['主机低于 0.3.0-dev.27：扫网址码并输入主机密钥']);
  assert.ok(cards.iphone.includes('<p class="p-sub">用 Safari，不用装 Polyforge App</p>'), 'Tailscale is an app to install, Polyforge is not');

  const facts = Object.fromEntries(['mac', 'android'].map(id => [id, factList(cards[id].match(/<dl class="facts">([\s\S]*?)<\/dl>/)[1])]));
  assert.deepEqual(Object.keys(facts.mac), ['签名', '发布', '固定地址', 'sha256']);
  assert.deepEqual(Object.keys(facts.android), ['文件', '版本', '发布', '固定地址', 'sha256'], 'no minHost in the envelope: no host line');
  assert.ok(!cards.android.includes('0.3.0-dev.26') && !cards.android.includes('主机需'), 'host requirement is not hardcoded');
  assert.ok(facts.mac.签名.includes('ad-hoc') && facts.mac.发布 === '2026-12-02' && facts.mac.固定地址.startsWith('<code>https://dl.polyforge.silgrid.ai/channels/dev/mac/latest</code>'));
  assert.ok(facts.android.文件 === `<code>${apk.file}</code>` && facts.android.版本.includes(`versionCode ${apk.versionCode}`) && facts.android.版本.includes(apk.version));
  assert.ok(facts.android.固定地址.startsWith('<code>https://dl.polyforge.silgrid.ai/channels/dev/android/latest</code>'));
  // sha256 in monospace with a copy button (copy.js copies the element named by data-copy).
  for (const [id, sha] of [['mac', mac.sha256], ['android', apk.sha256]]) {
    assert.equal(facts[id].sha256, `<code id="sha-${id}">${sha}</code> <button type="button" class="copy" data-copy="sha-${id}" aria-live="polite">复制</button>`);
  }
  rmSync(dir, { recursive: true });

  // A notarized Mac build has no first-open steps; a release-signed APK has no uninstall note.
  const signed = run({ signing: 'developer-id' }, { android: { signing: 'release' } });
  const signedIndex = readFileSync(join(signed.dir, 'out', 'index.html'), 'utf8');
  const signedMac = signedIndex.split('id="mac"')[1].split('</article>')[0];
  assert.equal(stepLists(signedMac).length, 1);
  assert.ok(!signedMac.includes('仍要打开') && !signedMac.includes('Control') && factList(signedMac).签名.includes('Developer ID'));
  assert.ok(!signedIndex.includes('debug 签名'));
  rmSync(signed.dir, { recursive: true });
});

test('/verify/: checking steps and the installer audit are numbered lists', () => {
  const { dir } = run({}, { android: {} });
  const verify = readFileSync(join(dir, 'out', 'verify/index.html'), 'utf8');
  const vsteps = verify.match(/<ol class="vsteps">([\s\S]*?)<\/ol>/)[1];
  assert.deepEqual([...vsteps.matchAll(/<h3>([\s\S]*?)<\/h3>/g)].map(m => m[1]), ['核对 sha256', '校验签名清单（需要 OpenSSL 3）']);
  const lists = stepLists(verify);
  checkSteps(lists, '/verify/');
  assert.equal(lists.length, 2);
  assert.deepEqual(lists[0].map(item => item.split(' ')[0]), ['下载', '核对', '审阅', '预演', '安装']);
  assert.ok(lists[0][3].includes('<code>sh install-mac.sh --dry-run</code>') && lists[0][0].includes('curl -fsSLo install-mac.sh https://polyforge.silgrid.ai/install-mac.sh'));
  assert.ok(lists[1].some(item => item.includes('codesign --verify --deep --strict')) && lists[1].some(item => item.includes('「未校验签名」')));
  assert.ok(!verify.includes('先下载、审阅、核对，再运行'), 'old prose gone');
  rmSync(dir, { recursive: true });
});

test('every page header ends with the GitHub source link (owner 12-03)', () => {
  const { dir } = run();
  for (const name of ['index.html', 'verify/index.html', '404.html']) {
    const html = readFileSync(join(dir, 'out', name), 'utf8');
    const nav = html.split('<header class="bar">')[1].split('</header>')[0];
    const links = [...nav.matchAll(/<a class="gh"([^>]*)>([\s\S]*?)<\/a>/g)];
    assert.equal(links.length, 1, name);
    const [, attrs, body] = links[0];
    assert.ok(attrs.includes(' href="https://github.com/silgrid/polyforge"') && attrs.includes(' target="_blank"') && attrs.includes(' rel="noopener noreferrer"')
      && attrs.includes(' aria-label="GitHub 上的 Polyforge 源码"'), `${name}: ${attrs}`);
    assert.match(body, /^<svg viewBox="0 0 16 16"[^>]* aria-hidden="true"[^>]*><path fill="currentColor" d="M8 0C[^"]+"\/><\/svg>$/, name);
    assert.ok(/<a class="gh"[^>]*>[\s\S]*?<\/a>\s*<\/nav>/.test(nav), `${name}: last item of the header nav`);
  }
  rmSync(dir, { recursive: true });
});

test('download section is client downloads only: five platform cards, Windows/Linux desktop 「即将推出」, no remote-host install (owner 12-03)', () => {
  for (const android of [{}, undefined]) {
    const { dir } = run({}, { android });
    const index = readFileSync(join(dir, 'out', 'index.html'), 'utf8');
    const download = index.split('id="download"')[1].split('</section>\n</main>')[0];
    const dev = download.split('id="dev"')[1];
    const cards = [...dev.matchAll(/<article id="(\w+)" class="(platform[^"]*)"[^>]*>([\s\S]*?)<\/article>/g)].map(m => ({ id: m[1], cls: m[2], body: m[3] }));
    assert.deepEqual(cards.map(c => c.id), ['mac', 'windows', 'linux', 'android', 'iphone'], 'five client platforms in order');
    for (const { id, cls, body } of cards) {
      const soon = id === 'windows' || id === 'linux';
      assert.equal(cls.split(' ').includes('platform-soon'), soon, `${id}: muted class`);
      if (!soon) { assert.ok(!body.includes('即将推出'), `${id}: available`); continue; }
      // Not built yet: an accessible 「即将推出」 label inside the heading, no download link, no button, no details.
      assert.match(body, /<h4>(Windows|Linux) <span class="soon">即将推出<\/span><\/h4>/, id);
      assert.ok(!/<a\b|<button\b|\bdownload\b|<details\b|dl\.polyforge/.test(body), `${id}: no download: ${body}`);
      assert.ok(body.includes('桌面应用'), `${id}: desktop app`);
    }
    // Remote hosts are not a client download: no install steps or host facts anywhere in the download section, one hint line under the grid.
    for (const banned of ['远程主机</h4>', '新建 Docker 主机', '添加远程主机', '连接已有主机', 'Docker', 'root SSH', 'Compose', '~/polyforge/data', '~/polyforge/workspace', 'amd64']) {
      assert.ok(!download.includes(banned), `download section mentions ${banned}`);
    }
    const hint = [...download.matchAll(/<p class="note hosts-note">([\s\S]*?)<\/p>/g)].map(m => m[1]);
    assert.deepEqual(hint, ['Linux 服务器可在应用里用向导添加为远程主机。']);
    assert.ok(dev.indexOf('class="note hosts-note"') > dev.lastIndexOf('</article>'), 'hint is under the grid');
    // Stable/dev split stays; the 「主机」 feature card still mentions remote hosts.
    assert.ok(download.split('<section id="release"')[1].split('</section>')[0].includes('正式版尚未发布'));
    assert.ok(/<h3>主机：本机与远程主机<\/h3>\s*<\/div>\s*<p>[^<]*Linux 服务器[^<]*远程主机[^<]*<\/p>/.test(index));
    assert.ok(!index.includes('添加 Linux 远程主机。">'), 'meta description is about clients');
    rmSync(dir, { recursive: true });
  }
});

test('Android 「主机需 … 或更新」 comes from the optional minHost of the envelope (SITE6)', () => {
  const cardOf = index => index.split('id="android"')[1].split('</article>')[0];
  const { dir } = run({}, { android: { minHost: '0.3.0-dev.26' } });
  const card = cardOf(readFileSync(join(dir, 'out', 'index.html'), 'utf8'));
  const facts = factList(card.match(/<dl class="facts">([\s\S]*?)<\/dl>/)[1]);
  assert.deepEqual(Object.keys(facts), ['文件', '版本', '发布', '主机', '固定地址', 'sha256']);
  assert.equal(facts.主机, '需 0.3.0-dev.26 或更新');
  assert.equal(plain(card).match(/主机需[^或]*或更新/)?.[0], '主机需0.3.0-dev.26或更新');
  rmSync(dir, { recursive: true });
  const other = run({}, { android: { minHost: '0.3.0-dev.29' } });
  assert.ok(cardOf(readFileSync(join(other.dir, 'out', 'index.html'), 'utf8')).includes('<dt>主机</dt><dd>需 0.3.0-dev.29 或更新</dd>'));
  rmSync(other.dir, { recursive: true });
  // Absent (the live dev.26 envelope): no host line at all.
  const without = run({}, { android: {} });
  const plainCard = cardOf(readFileSync(join(without.dir, 'out', 'index.html'), 'utf8'));
  assert.ok(!plainCard.includes('<dt>主机</dt>') && !plainCard.includes('主机需') && !plainCard.includes('主机要求'));
  rmSync(without.dir, { recursive: true });
  // A malformed minHost is refused like any other bad field.
  for (const minHost of ['', 'dev.26', '0.3.0-dev.26<b>', 26, null]) rejects(/android payload: bad minHost/, {}, { android: { minHost } });
});

test('Mac DMG (owner 12-03): with the envelope\'s optional dmg the DMG is the main download, the zip one link away', () => {
  const dmg = { file: 'Polyforge-0.3.0-dev.25-arm64.dmg', size: 345678901, sha256: 'd3'.repeat(32) };
  const mac = macPayload();
  const dl = 'https://dl.polyforge.silgrid.ai/channels/dev/mac';
  const { dir } = run({ dmg });
  const index = readFileSync(join(dir, 'out', 'index.html'), 'utf8');
  // Hero 「下载 Mac 版」 is the first download link and the DMG's stable URL; the size shown is the DMG's.
  assert.match(index, /<a class="button primary big" href="https:\/\/dl\.polyforge\.silgrid\.ai\/channels\/dev\/mac\/latest\.dmg" download>/);
  assert.equal(index.indexOf(' download>'), index.indexOf('mac/latest.dmg" download>') + 'mac/latest.dmg"'.length);
  assert.ok(index.split('class="hero-meta"')[1].split('</p>')[0].includes('345.7 MB'));
  const card = index.split('id="mac"')[1].split('</article>')[0];
  const [summary, more] = card.split('<details class="more">');
  assert.ok(summary.includes(`<a class="button primary" href="${dl}/latest.dmg" download>下载 ${dmg.file}</a>`), 'Mac card button → DMG');
  assert.ok(summary.includes(`<a href="${dl}/latest" download>zip 包</a>`), 'the zip stays as a secondary link');
  assert.ok(summary.includes('345.7 MB') && !summary.includes(dmg.sha256) && !summary.includes(mac.sha256));
  const notes = [...summary.matchAll(/<p class="note">([\s\S]*?)<\/p>/g)].map(m => m[1]);
  assert.ok(notes.includes('打开后拖进「应用程序」；首次被拦：按住 Control 点按 → 「打开」'), notes.join(' | '));
  for (const note of notes) assert.ok(stepWidth(note) <= 24, `note ${stepWidth(note)} wide: ${plain(note)}`);
  const facts = factList(more.match(/<dl class="facts">([\s\S]*?)<\/dl>/)[1]);
  assert.deepEqual(Object.keys(facts), ['签名', '发布', '固定地址', 'sha256', 'zip 地址', 'zip sha256']);
  assert.ok(facts.固定地址.startsWith(`<code>${dl}/latest.dmg</code>`) && facts['zip 地址'].startsWith(`<code>${dl}/latest</code>`));
  assert.equal(facts.sha256, `<code id="sha-mac-dmg">${dmg.sha256}</code> <button type="button" class="copy" data-copy="sha-mac-dmg" aria-live="polite">复制</button>`);
  assert.equal(facts['zip sha256'], `<code id="sha-mac">${mac.sha256}</code> <button type="button" class="copy" data-copy="sha-mac" aria-live="polite">复制</button>`);
  // install-mac.sh (and the in-app update) keep the zip.
  assert.ok(readFileSync(join(dir, 'out', 'install-mac.sh'), 'utf8').includes(`PF_FILE='${mac.file}'`));
  // /verify/ links the versioned DMG with its size and sha256 and shows the check.
  const verify = readFileSync(join(dir, 'out', 'verify/index.html'), 'utf8');
  assert.ok(verify.includes(`<a href="${dl}/${dmg.file}">${dmg.file}</a>`) && verify.includes(`${dmg.size} 字节`) && verify.includes(`<code class="fp">${dmg.sha256}</code>`));
  assert.ok(verify.includes(`shasum -a 256 ${dmg.file}\n# 应当输出 ${dmg.sha256}`));
  rmSync(dir, { recursive: true });

  // Notarized: no first-open hint, the drag hint stays.
  const signed = run({ dmg, signing: 'developer-id' });
  const signedCard = readFileSync(join(signed.dir, 'out', 'index.html'), 'utf8').split('id="mac"')[1].split('<details')[0];
  assert.deepEqual([...signedCard.matchAll(/<p class="note">([\s\S]*?)<\/p>/g)].map(m => m[1]).filter(n => !n.includes('zip')), ['打开后拖进「应用程序」']);
  rmSync(signed.dir, { recursive: true });

  // A malformed dmg is refused like any other bad field.
  for (const bad of [null, 'x.dmg', {}, { ...dmg, file: 'Polyforge.zip' }, { ...dmg, file: '../x.dmg' }, { ...dmg, size: 0 }, { ...dmg, size: 2 ** 31 },
    { ...dmg, sha256: 'D3'.repeat(32) }, { ...dmg, extra: 1 }]) rejects(/payload: bad dmg/, { dmg: bad });
});

// Owner 12-04 (SITEBLUE): the page accent is the app icon's blue, read from the brand master so the two cannot drift
// apart again (the favicon too); accent text and button pairs keep WCAG AA contrast (≥ 4.5:1) in light and dark. How the
// other accent tokens derive from the icon is written above the colour block in src/style.css.
test('accent blue is the app icon blue; accent text and buttons keep AA contrast (owner 12-04)', () => {
  const fill = svg => svg.match(/<rect\b[^>]*\bfill="(#[0-9a-f]{6})"/i)[1].toLowerCase();
  const icon = fill(readFileSync(new URL('../../brand/icon-master.svg', import.meta.url), 'utf8'));
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const lum = hex => rgb(hex).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const contrast = (a, b) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  const tokens = text => Object.fromEntries([...text.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(m => [m[1], m[2].toLowerCase()]));
  const [light, dark] = css.split('@media (prefers-color-scheme: dark)').slice(0, 2).map(tokens);
  assert.equal(light.accent, icon, 'light --accent is the icon blue (apps/brand/icon-master.svg)');
  assert.equal(fill(readFileSync(new URL('../src/favicon.svg', import.meta.url), 'utf8')), icon, 'favicon background is the icon blue');
  for (const [scheme, t] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg] of [['accent-fg', 'accent'], ['accent-fg', 'accent-hover'], ['accent-text', 'bg'], ['accent-text', 'card'], ['accent-text', 'bg-alt'],
      ['accent-text', 'accent-soft'], ['link', 'bg'], ['link', 'bg-alt']]) {
      assert.ok(contrast(t[fg], t[bg]) >= 4.5, `${scheme} --${fg} on --${bg}: ${contrast(t[fg], t[bg]).toFixed(2)}`);
    }
  }
});

test('Linux host command: the 开发版 entry\'s carries --dev, every other section\'s none; each pins its channel\'s installer', () => {
  const dir = tmp();
  const mac = ch => envelope(key, macPayload({ channel: ch, version: ch === 'dev' ? '0.3.0-rc.5.dev.1' : '0.3.0-rc.4' }));
  const linux = (ch, extra = {}) => envelope(key, installerPayload({ channel: ch, ...extra }));
  const channels = {
    rc: { envelopeText: mac('rc'), installerEnvelopeText: linux('rc') },
    dev: { envelopeText: mac('dev'), installerEnvelopeText: linux('dev', { version: '0.3.0-rc.5.dev.1', sha256: 'd5'.repeat(32) }) },
    release: { envelopeText: mac('release') },
  };
  const result = build({ channels, primary: 'rc', publicKeyPem: key.publicPem, out: join(dir, 'out') });
  const out = join(dir, 'out');
  const index = readFileSync(join(out, 'index.html'), 'utf8');
  const section = ch => index.split(`<section id="${ch}"`)[1].split('</section>')[0];
  const site = 'https://polyforge.silgrid.ai';
  assert.equal(linuxCommand(site, 'dev'), `curl -fsSL ${site}/install-linux-dev.sh | sudo bash -s -- --dev --scheme https --host HOST --port 443 ` +
    '--data-dir /srv/polyforge/data --workspace-dir /srv/polyforge/workspace');
  // The 开发版 entry: shown only for the developer list (data-dev-channel), its Mac app the dev channel's, its host --dev.
  assert.match(index, /<section id="dev" data-dev-channel hidden class="panel panel-dev"/);
  assert.ok(section('dev').includes(`<code id="install-cmd-linux-dev">${linuxCommand(site, 'dev')}</code>`));
  assert.ok(section('dev').includes('https://dl.polyforge.silgrid.ai/channels/dev/mac/latest'));
  assert.ok(section('dev').includes(`curl -fsSL ${site}/install-mac-dev.sh | sh`));
  // The other entries: the same command without --dev; a channel without an installer envelope has none.
  assert.ok(section('rc').includes(`<code id="install-cmd-linux-rc">${linuxCommand(site, 'rc')}</code>`));
  assert.ok(!linuxCommand(site, 'rc').includes('--dev') && !linuxCommand(site, 'release').includes('--dev'));
  assert.ok(!section('release').includes('install-linux'));
  assert.equal(index.split('--dev').length - 1, 1, 'only the dev entry\'s command carries --dev');
  // The scripts pin each channel's installer package and run install-workstation.sh with the arguments given.
  assert.ok(result.files.includes('install-linux-rc.sh') && result.files.includes('install-linux-dev.sh') && !result.files.includes('install-linux-release.sh'));
  const dev = readFileSync(join(out, 'install-linux-dev.sh'), 'utf8');
  for (const pin of ["PF_VERSION='0.3.0-rc.5.dev.1'", "PF_FILE='polyforge-host-installer-v0.3.0-rc.5.dev.1.tar.gz'", "PF_SIZE='15000'",
    `PF_SHA256='${'d5'.repeat(32)}'`, "PF_DL='https://dl.polyforge.silgrid.ai'", "PF_CHANNEL='dev'"]) assert.ok(dev.includes(pin), pin);
  assert.ok(!dev.includes('@@') && dev.endsWith('main "$@"\n'));
  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8');
  assert.ok(sums.includes(`${createHash('sha256').update(dev).digest('hex')}  install-linux-dev.sh`));
  rmSync(dir, { recursive: true });
});

test('an installer envelope that does not verify or does not describe its channel\'s installer package is refused', () => {
  const mac = envelope(key, macPayload({ channel: 'rc', version: '0.3.0-rc.4' }));
  for (const [what, text] of [
    ['kind', envelope(key, installerPayload({ kind: 'mac-app' }))],
    ['channel', envelope(key, installerPayload({ channel: 'dev' }))],
    ['file', envelope(key, installerPayload({ file: 'other.tar.gz' }))],
    ['size', envelope(key, installerPayload({ size: 2 ** 30 }))],
    ['sha256', envelope(key, installerPayload({ sha256: 'x' }))],
  ]) {
    const dir = tmp();
    assert.throws(() => build({ channels: { rc: { envelopeText: mac, installerEnvelopeText: text } }, primary: 'rc', publicKeyPem: key.publicPem,
      out: join(dir, 'out') }), error => error instanceof BuildError && error.message === `installer payload: bad ${what}`, what);
    rmSync(dir, { recursive: true, force: true });
  }
  // Another key, or a version the envelope reader refuses: the envelope itself is refused.
  for (const text of [envelope(makeKey(), installerPayload()), envelope(key, installerPayload({ version: 'v1', file: 'polyforge-host-installer-vv1.tar.gz' }))]) {
    const dir = tmp();
    assert.throws(() => build({ channels: { rc: { envelopeText: mac, installerEnvelopeText: text } }, primary: 'rc',
      publicKeyPem: key.publicPem, out: join(dir, 'out') }), error => error instanceof BuildError && /^installer envelope:/.test(error.message));
    rmSync(dir, { recursive: true, force: true });
  }
});
