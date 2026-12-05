// Build the static home page (plan-distribution v2 §3.1, §5.3; v1 §2.2) from the channel's signed mac envelope and,
// when given, its android envelope. The page has a stable section (nothing released yet: it points at dev) and a
// dev section (Mac app + install-mac.sh, Android APK).
// Node 24 stdlib only. Usage:
//   node site/build.mjs --mac-envelope manifest-<v>.json [--android-envelope android-manifest-<v>.json] --public-key dev.pem --out DIR
//        [--channel dev] [--dl-origin https://dl.polyforge.silgrid.ai] [--site-origin https://polyforge.silgrid.ai]
// The envelope ({key, payload, signature}) is verified with the public key before anything is read from it; the
// version, size, sha256 and file names on the pages and the values pinned in install-mac.sh all come from its
// payload. Home page download buttons use the stable URL <dl>/channels/<channel>/<mac|android>/latest, and the Mac DMG's
// <dl>/channels/<channel>/mac/latest.dmg when the mac envelope names one (the VM answers 302 to the versioned file the
// live signed pointer names, R/vm/PROVISION.md); /verify/ links the versioned files. Nothing is fetched at build time. Writes DIR/{index.html, verify/index.html, 404.html, style.css, copy.js,
// favicon.svg, install-mac.sh, SHA256SUMS}; DIR must not exist or be empty.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
const GiB = 1024 ** 3;
export const GITHUB = 'https://github.com/silgrid/polyforge';
// The docs/ tree the home page's 「三种用法」 cards link (owner 12-05). The public main still carries v0.2.4; the 0.3 docs
// are on the public polyforge/polyforge-286 branch. Point this at blob/main once 0.3 lands on main.
export const DOCS = `${GITHUB}/blob/polyforge/polyforge-286/docs`;
// GitHub mark (Octicons mark-github, 16 px grid).
const GITHUB_MARK = 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z';

export class BuildError extends Error {}
const fail = message => { throw new BuildError(message); };

/** Key id as used in envelopes: `<channel>-` + first 16 hex of sha256(DER SPKI). */
export function keyInfo(pem, channel) {
  let key;
  try { key = createPublicKey(pem); } catch { fail('public key: not a PEM public key'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('public key: not Ed25519');
  const der = key.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(der).digest('hex');
  return { key, fingerprint, keyId: `${channel}-${fingerprint.slice(0, 16)}`, pem: key.export({ type: 'spki', format: 'pem' }).toString() };
}

/** Verify a signed envelope ({key, payload, signature}) and return its parsed payload. LABEL prefixes errors. */
function readEnvelope(text, { key, keyId }, label = '') {
  let envelope;
  try { envelope = JSON.parse(text); } catch { fail(`${label}envelope: not JSON`); }
  if (!envelope || typeof envelope !== 'object' || Object.keys(envelope).sort().join() !== 'key,payload,signature') fail(`${label}envelope: keys must be exactly key, payload, signature`);
  const { key: id, payload, signature } = envelope;
  if (id !== keyId) fail(`${label}envelope: key ${JSON.stringify(id)} is not ${keyId}`);
  const b64 = /^[A-Za-z0-9+/]+={0,2}$/;
  if (typeof payload !== 'string' || !b64.test(payload) || typeof signature !== 'string' || !b64.test(signature)) fail(`${label}envelope: payload and signature must be base64`);
  const bytes = Buffer.from(payload, 'base64');
  const sig = Buffer.from(signature, 'base64');
  if (sig.length !== 64 || !verify(null, bytes, key, sig)) fail(`${label}envelope: signature does not verify`);
  try { return JSON.parse(bytes.toString('utf8')); } catch { fail(`${label}payload: not JSON`); }
}

/** Verify a signed envelope and return its parsed mac-app payload. */
export function readMacEnvelope(text, keys, channel) {
  const p = readEnvelope(text, keys);
  const want = (cond, field) => { if (!cond) fail(`payload: bad ${field}`); };
  want(p.schema === 2, 'schema');
  want(p.kind === 'mac-app', 'kind');
  want(p.channel === channel, 'channel');
  want(typeof p.version === 'string' && /^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(p.version), 'version');
  want(typeof p.published === 'string' && !Number.isNaN(Date.parse(p.published)), 'published');
  want(p.arch === 'arm64', 'arch');
  want(typeof p.file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*\.zip$/.test(p.file), 'file');
  want(Number.isSafeInteger(p.size) && p.size > 0 && p.size <= GiB, 'size');
  want(typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256), 'sha256');
  want(typeof p.minMacOS === 'string' && /^\d+(\.\d+){0,2}$/.test(p.minMacOS), 'minMacOS');
  want(p.signing === 'adhoc' || p.signing === 'developer-id', 'signing');
  // Optional (owner 12-03): the DMG of the same app beside the zip in <dl>/channels/<channel>/mac/. Envelopes up to
  // dev.27 have none: the page then offers the zip only. That zip-only page is transition code for a site-only rebuild
  // or a revert while such an envelope is live; make dmg required once the dev and stable channels can no longer go
  // live on a mac envelope without one (dev.27 and older pruned).
  const dmg = p.dmg;
  want(dmg === undefined || (dmg !== null && typeof dmg === 'object' && !Array.isArray(dmg) && Object.keys(dmg).sort().join() === 'file,sha256,size' &&
    typeof dmg.file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*\.dmg$/.test(dmg.file) && Number.isSafeInteger(dmg.size) && dmg.size > 0 &&
    dmg.size <= GiB && typeof dmg.sha256 === 'string' && /^[0-9a-f]{64}$/.test(dmg.sha256)), 'dmg');
  return p;
}

/** Verify a signed envelope and return its parsed android-apk payload (plan-distribution v2 §4.2). */
export function readAndroidEnvelope(text, keys, channel) {
  const p = readEnvelope(text, keys, 'android ');
  const want = (cond, field) => { if (!cond) fail(`android payload: bad ${field}`); };
  want(p.schema === 2, 'schema');
  want(p.kind === 'android-apk', 'kind');
  want(p.channel === channel, 'channel');
  want(typeof p.version === 'string' && /^\d+\.\d+\.\d+(-[a-z]+\.\d+(\.[a-z0-9]+)?)?$/.test(p.version), 'version');
  want(typeof p.published === 'string' && !Number.isNaN(Date.parse(p.published)), 'published');
  want(typeof p.file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*\.apk$/.test(p.file), 'file');
  want(Number.isSafeInteger(p.size) && p.size > 0 && p.size <= GiB, 'size');
  want(typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256), 'sha256');
  want(Number.isSafeInteger(p.versionCode) && p.versionCode > 0, 'versionCode');
  want(p.versionName === undefined || (typeof p.versionName === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(p.versionName)), 'versionName');
  want(Number.isSafeInteger(p.minSdk) && p.minSdk >= 21 && p.minSdk <= 99, 'minSdk');
  want(p.certSha256 === undefined || (typeof p.certSha256 === 'string' && /^[0-9a-f]{64}$/.test(p.certSha256)), 'certSha256');
  // Optional: the oldest host Bundle the APK pairs with (V/android/app/build.gradle.kts `minHost`, R/lib/android-pin.sh).
  want(p.minHost === undefined || (typeof p.minHost === 'string' && /^\d+\.\d+\.\d+(-[a-z]+\.\d+)?$/.test(p.minHost)), 'minHost');
  return p;
}

const esc = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fill = (template, values) => template.replace(/\{\{(\w+)\}\}/g, (_, name) => {
  if (!(name in values)) fail(`template: unknown placeholder ${name}`);
  return values[name];
});

/** install-mac.sh with the pinned values and the segfetch library inlined. */
export function renderInstaller({ mac, keys, dl, channel }) {
  const template = readFileSync(join(here, 'install-mac.sh'), 'utf8');
  const segfetch = readFileSync(join(here, '..', 'workstation', 'channel', 'segfetch.sh'), 'utf8');
  const lib = /^# BEGIN segfetch-lib\n([\s\S]*?)^# END segfetch-lib$/m.exec(segfetch)?.[1] ?? fail('segfetch.sh: library markers missing');
  const pins = { VERSION: mac.version, FILE: mac.file, SIZE: String(mac.size), SHA256: mac.sha256, DL: dl, CHANNEL: channel,
    MIN_MACOS: mac.minMacOS, KEY_ID: keys.keyId };
  let out = template.replace(/^# @@SEGFETCH-LIB@@$/m, () => `# --- segfetch library, inlined from workstation/channel/segfetch.sh ---\n${lib}# --- end of segfetch library ---`);
  out = out.replace(/@@PUBLIC_KEY_PEM@@\n/, () => keys.pem);
  out = out.replace(/@@([A-Z0-9_]+)@@/g, (_, name) => pins[name] ?? fail(`install-mac.sh: unknown pin ${name}`));
  if (out.includes('@@')) fail('install-mac.sh: unreplaced marker');
  return out;
}

const mb = size => (size / 1e6).toFixed(1);
const group = hex => hex.match(/.{1,4}/g).join(' ');

const ANDROID_RELEASE = { 21: '5.0', 22: '5.1', 23: '6.0', 24: '7.0', 25: '7.1', 26: '8.0', 27: '8.1', 28: '9', 29: '10', 30: '11',
  31: '12', 32: '12L', 33: '13', 34: '14', 35: '15', 36: '16' };

/** The Android card of the dev section and its /verify/ section (both empty-state when there is no APK yet). */
function androidBlocks(apk, base) {
  const head = sub => `<header class="p-head">
              <svg class="p-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="2.5" width="14" height="19" rx="2.5"/><path d="M10 18.5h4"/></svg>
              <div><h4>Android</h4><p class="p-sub">${sub}</p></div>
            </header>`;
  if (!apk) {
    return { index: `<article id="android" class="platform">
            ${head('App')}
            <p class="placeholder">Android 版尚未发布。</p>
          </article>`, verify: '' };
  }
  const url = esc(`${base}/${apk.file}`), file = esc(apk.file), name = esc(apk.versionName ?? apk.version);
  const envelopeUrl = esc(`${base}/manifest-${apk.version}.json`), envelopeFile = esc(`manifest-${apk.version}.json`);
  const min = ANDROID_RELEASE[apk.minSdk] ? `Android ${ANDROID_RELEASE[apk.minSdk]} 或更新` : `Android API ${apk.minSdk} 或更新`;
  // A debug-signed APK (the dev builds so far): a later release-signed build has another certificate and cannot install over it.
  const debugNote = apk.signing === 'debug' ? '\n              <p class="note">debug 签名：正式签名版需先卸载此版再装</p>' : '';
  // The host requirement only when the envelope states it (minHost); older envelopes have none, so no line.
  const host = apk.minHost ? `\n                <dt>主机</dt><dd>需 ${esc(apk.minHost)} 或更新</dd>` : '';
  const cert = apk.certSha256 ? `\n  <tr><th>签名证书</th><td><code class="fp">SHA-256 ${apk.certSha256}</code></td></tr>` : '';
  // Owner 12-03 (SITE4): procedures as numbered steps (≤ 6, each short), at most a note line, facts as a key/value list.
  const index = `<article id="android" class="platform">
            ${head(`版本 <strong>${name}</strong> · arm64 · ${min} · ${mb(apk.size)} MB`)}
            <p><a class="button primary" href="${esc(`${base}/latest`)}" download>下载 Android 版（APK）</a></p>
            <details class="more">
              <summary>详细信息</summary>
              <ol class="steps">
                <li>用手机浏览器打开本页</li>
                <li>允许浏览器「安装未知应用」</li>
                <li>下载并安装（可覆盖旧版）</li>
                <li>主机开启「对外访问」</li>
                <li>在主机「设置 → 对外访问 → 手机」点「添加手机」</li>
                <li>用 App 扫码配对</li>
              </ol>
              <p class="note">App 内置 Tailscale，不用另装 Tailscale App</p>${debugNote}
              <dl class="facts">
                <dt>文件</dt><dd><code>${file}</code></dd>
                <dt>版本</dt><dd>versionCode ${apk.versionCode} · 频道版本 ${esc(apk.version)}</dd>
                <dt>发布</dt><dd>${esc(apk.published.slice(0, 10))}</dd>${host}
                <dt>固定地址</dt><dd><code>${esc(`${base}/latest`)}</code> <span class="note">总指向本频道当前版本</span></dd>
                <dt>sha256</dt><dd><code id="sha-android">${apk.sha256}</code> <button type="button" class="copy" data-copy="sha-android" aria-live="polite">复制</button></dd>
              </dl>
            </details>
          </article>`;
  const verify = `
<h2 id="android">Android 版 ${name}</h2>
<table class="kv">
  <tr><th>文件</th><td><a href="${url}">${file}</a></td></tr>
  <tr><th>大小</th><td>${apk.size} 字节</td></tr>
  <tr><th>sha256</th><td><code class="fp">${apk.sha256}</code></td></tr>${cert}
  <tr><th>签名清单</th><td><a href="${envelopeUrl}">${envelopeFile}</a></td></tr>
</table>
<p class="note">核对方法同 Mac 版：<code>sha256sum ${file}</code>；签名清单换成 <code>${envelopeFile}</code>。</p>
`;
  return { index, verify };
}

export function build({ envelopeText, androidEnvelopeText, publicKeyPem, out, channel = 'dev', dl = 'https://dl.polyforge.silgrid.ai', site = 'https://polyforge.silgrid.ai' }) {
  for (const [name, value] of [['dl-origin', dl], ['site-origin', site]]) {
    let url;
    try { url = new URL(value); } catch { fail(`${name}: not a URL`); }
    if (url.protocol !== 'https:' || url.search || url.hash || url.username || value.endsWith('/')) fail(`${name}: must be https://host[/path] without a trailing slash`);
  }
  if (!/^[a-z][a-z0-9-]*$/.test(channel)) fail('channel: bad name');
  const keys = keyInfo(publicKeyPem, channel);
  const mac = readMacEnvelope(envelopeText, keys, channel);
  const android = androidEnvelopeText === undefined ? null : readAndroidEnvelope(androidEnvelopeText, keys, channel);
  let existing = [];
  try { existing = readdirSync(out); } catch { /* created below */ }
  if (existing.length) fail(`out: ${out} is not empty`);

  const installer = renderInstaller({ mac, keys, dl, channel });
  const installerSha = createHash('sha256').update(installer).digest('hex');
  const macBase = `${dl}/channels/${channel}/mac`;
  const adhoc = mac.signing === 'adhoc';
  // With a DMG (owner 12-03) the browser download is the DMG (open, drag onto Applications) at its own stable URL
  // <mac>/latest.dmg; the zip (install-mac.sh, the in-app update) stays one link away.
  const dmg = mac.dmg;
  const copySha = (id, sha) => `<code id="${id}">${sha}</code> <button type="button" class="copy" data-copy="${id}" aria-live="polite">复制</button>`;
  const latestFact = url => `<dt>固定地址</dt><dd><code>${esc(url)}</code> <span class="note">总指向本频道当前版本</span></dd>`;
  const blocks = androidBlocks(android, `${dl}/channels/${channel}/android`);
  const src = name => readFileSync(join(here, 'src', name), 'utf8');
  const values = {
    workflowSvg: src('workflow.html').trimEnd(),
    version: esc(mac.version),
    channel: esc(channel),
    channelLabel: channel === 'dev' ? '开发版（dev 频道）' : esc(`${channel} 频道`),
    published: esc(mac.published.slice(0, 10)),
    macUrl: esc(`${macBase}/${mac.file}`),
    macPrimaryUrl: esc(dmg ? `${macBase}/latest.dmg` : `${macBase}/latest`),
    macPrimaryFile: esc(dmg ? dmg.file : mac.file),
    macZipLink: dmg ? `<p class="note">或下载 <a href="${esc(`${macBase}/latest`)}" download>zip 包</a></p>\n            ` : '',
    macLinkFacts: dmg ? `                ${latestFact(`${macBase}/latest.dmg`)}
                <dt>sha256</dt><dd>${copySha('sha-mac-dmg', dmg.sha256)}</dd>
                <dt>zip 地址</dt><dd><code>${esc(`${macBase}/latest`)}</code></dd>
                <dt>zip sha256</dt><dd>${copySha('sha-mac', mac.sha256)}</dd>` : `                ${latestFact(`${macBase}/latest`)}
                <dt>sha256</dt><dd>${copySha('sha-mac', mac.sha256)}</dd>`,
    macDmgRows: dmg ? `
  <tr><th>DMG</th><td><a href="${esc(`${macBase}/${dmg.file}`)}">${esc(dmg.file)}</a></td></tr>
  <tr><th>DMG 大小</th><td>${dmg.size} 字节</td></tr>
  <tr><th>DMG sha256</th><td><code class="fp">${dmg.sha256}</code></td></tr>` : '',
    macDmgCheck: dmg ? `\nshasum -a 256 ${esc(dmg.file)}\n# 应当输出 ${dmg.sha256}` : '',
    macDmgFields: dmg ? '；DMG 对 dmg 里的同名三项' : '',
    macFile: esc(mac.file),
    macSizeMb: mb(dmg ? dmg.size : mac.size),
    macSize: String(mac.size),
    macSha: mac.sha256,
    minMacOS: esc(mac.minMacOS),
    envelopeUrl: esc(`${macBase}/manifest-${mac.version}.json`),
    envelopeFile: esc(`manifest-${mac.version}.json`),
    keyUrl: esc(`${dl}/keys/${channel}.pem`),
    keyFile: esc(`${channel}.pem`),
    keyId: esc(keys.keyId),
    fingerprint: group(keys.fingerprint),
    fingerprintRaw: keys.fingerprint,
    publicKeyPem: esc(keys.pem.trim()),
    installCmd: esc(`curl -fsSL ${site}/install-mac.sh | sh`),
    installUrl: esc(`${site}/install-mac.sh`),
    installerSha,
    // Owner 12-03: source link in every page header (inline mark, no request; currentColor follows the theme).
    githubLink: `<a class="gh" href="${GITHUB}" target="_blank" rel="noopener noreferrer" aria-label="GitHub 上的 Polyforge 源码" title="GitHub 上的 Polyforge 源码"><svg viewBox="0 0 16 16" width="20" height="20" aria-hidden="true" focusable="false"><path fill="currentColor" d="${GITHUB_MARK}"/></svg></a>`,
    docs: DOCS,
    androidBlock: blocks.index,
    androidVerifyBlock: blocks.verify,
    // Browser downloads carry the quarantine flag: an ad-hoc app is blocked on first open, so say how right here.
    browserHint: dmg ? `<p class="note">打开后拖进「应用程序」${adhoc ? '；首次被拦：按住 Control 点按 → 「打开」' : ''}</p>`
      : adhoc ? '<p class="note">首次打开被拦：按住 Control 点按 → 「打开」</p>' : '',
    gatekeeperSteps: adhoc ? `                <div>
                  <p class="d-head">首次打开（浏览器下载）</p>
                  <ol class="steps">
                    <li>在「访达」按住 Control 点按应用</li>
                    <li>选「打开」</li>
                    <li>macOS 15：系统设置 → 隐私与安全性 → 「仍要打开」</li>
                  </ol>
                </div>` : '',
    macSigning: adhoc ? 'ad-hoc，还没有 Apple 公证' : 'Developer ID，已经 Apple 公证',
  };
  const page = name => fill(src(name), values);
  const files = {
    'index.html': page('index.html'),
    'verify/index.html': page('verify.html'),
    '404.html': page('404.html'),
    'style.css': src('style.css'),
    'copy.js': src('copy.js'),
    'favicon.svg': src('favicon.svg'),
    'install-mac.sh': installer,
  };
  mkdirSync(out, { recursive: true });
  const sums = [];
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), body, { flag: 'wx' });
    sums.push(`${createHash('sha256').update(body).digest('hex')}  ${name}`);
  }
  chmodSync(join(out, 'install-mac.sh'), 0o644);
  writeFileSync(join(out, 'SHA256SUMS'), `${sums.sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join('\n')}\n`, { flag: 'wx' });
  return { mac, android, keyId: keys.keyId, fingerprint: keys.fingerprint, installerSha, files: Object.keys(files) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const usage = 'Usage: node site/build.mjs --mac-envelope FILE [--android-envelope FILE] --public-key PEM --out DIR [--channel dev] [--dl-origin URL] [--site-origin URL]';
  let values;
  try {
    ({ values } = parseArgs({ options: { 'mac-envelope': { type: 'string' }, 'android-envelope': { type: 'string' }, 'public-key': { type: 'string' }, out: { type: 'string' },
      channel: { type: 'string', default: 'dev' }, 'dl-origin': { type: 'string', default: 'https://dl.polyforge.silgrid.ai' },
      'site-origin': { type: 'string', default: 'https://polyforge.silgrid.ai' } } }));
  } catch { console.error(usage); process.exit(2); }
  if (!values['mac-envelope'] || !values['public-key'] || !values.out) { console.error(usage); process.exit(2); }
  try {
    const result = build({ envelopeText: readFileSync(values['mac-envelope'], 'utf8'),
      androidEnvelopeText: values['android-envelope'] ? readFileSync(values['android-envelope'], 'utf8') : undefined, publicKeyPem: readFileSync(values['public-key'], 'utf8'),
      out: values.out, channel: values.channel, dl: values['dl-origin'], site: values['site-origin'] });
    console.log(JSON.stringify({ version: result.mac.version, file: result.mac.file, android: result.android?.file ?? null, keyId: result.keyId, installMacSha256: result.installerSha, files: result.files }));
  } catch (error) {
    if (!(error instanceof BuildError)) throw error;
    console.error(`site build: ${error.message}`);
    process.exit(1);
  }
}
