// Build the static home page (plan-distribution v2 §3.1, §5.3; v1 §2.2) from the channels' signed mac envelopes and,
// when given, their android envelopes. The page has one download section per channel (release, rc, dev); the primary
// channel's section carries the full platform grid and the hero's buttons, the others a compact Mac/Android card, or a
// "not released yet" note when that channel has no mac envelope.
// A channel given its Linux installer envelope also gets install-linux-<channel>.sh and a one-line Linux host command
// under its grid: with --dev in the dev section (the 开发版 entry), without it elsewhere.
// Node 24 stdlib only. Usage:
//   node site/build.mjs --mac-envelope CH=manifest-<v>.json ... [--android-envelope CH=android-manifest-<v>.json ...]
//        [--installer-envelope CH=installer-manifest-<v>.json ...]
//        --public-key dev.pem --out DIR [--primary rc] [--dl-origin https://dl.polyforge.silgrid.ai]
//        [--site-origin https://polyforge.silgrid.ai]
// Every envelope ({key, payload, signature}) is verified with the public key under the one key name (dev; a test-channel
// page: test) (../workstation/channel/envelope.mjs, beside this file in every tree that builds the page) before
// anything is read from it, and its payload must name the channel it is given for; the version, size, sha256 and file
// names on the pages and the values pinned in the install scripts all come from the payloads. Download buttons use the
// fixed URL <dl>/channels/<channel>/<mac|android>/latest, and the Mac DMG's <dl>/channels/<channel>/mac/latest.dmg when
// the mac envelope names one (the VM answers 302 to the versioned file the live signed pointer names, R/vm/PROVISION.md);
// /verify/ links the primary channel's versioned files. Nothing is fetched at build time. Writes DIR/{index.html,
// verify/index.html, 404.html, style.css, copy.js, favicon.svg, install-mac.sh (the primary channel's),
// install-mac-<channel>.sh (one per channel with a mac envelope), install-linux-<channel>.sh (one per channel with an
// installer envelope), export-v02/<sha256>.tar, SHA256SUMS}; DIR must not exist or be empty. export-v02/<sha256>.tar
// is the migration's export skill (../workstation/migrate-v02/kit.mjs, from the migrate-v02 directory beside this file
// in every tree that builds the page): the hosts of this release name that address and sha256 in their 「数据迁移」
// prompt, and the stage keeps every one once published.
import { createHash, createPublicKey } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { EnvelopeError, verifyEnvelope } from '../workstation/channel/envelope.mjs';
import { exportKit, kitPath } from '../workstation/migrate-v02/kit.mjs';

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

// The page's channels in the order of its switch; the primary one's section has the full grid and the hero's buttons.
export const CHANNELS = ['release', 'rc', 'dev'];
export const PRIMARY = 'rc';
const LABELS = { release: '正式版', rc: '预览版', dev: '开发版', test: '演练' };
const BADGES = { dev: '更新快，可能不稳定' };
// Every public channel is signed by one key under the name dev; the kit's rehearsal channel test by a throwaway key named test.
export const keyNameFor = primary => primary === 'test' ? 'test' : 'dev';
// Release versions (packages/shared/src/release-order.mjs spells them; not importable from every tree that builds the page).
const VERSION = /^\d+\.\d+\.\d+(-[a-z]+\.\d+(\.\d+)?)?(\.dev\.[1-9]\d*)?$/;

/** Key id as used in envelopes: `<name>-` + first 16 hex of sha256(DER SPKI). */
export function keyInfo(pem, name) {
  let key;
  try { key = createPublicKey(pem); } catch { fail('public key: not a PEM public key'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('public key: not Ed25519');
  const der = key.export({ type: 'spki', format: 'der' });
  const fingerprint = createHash('sha256').update(der).digest('hex');
  return { key, fingerprint, keyId: `${name}-${fingerprint.slice(0, 16)}`, pem: key.export({ type: 'spki', format: 'pem' }).toString() };
}

/** Verify a signed envelope ({key, payload, signature}) and return its parsed payload. LABEL prefixes errors. */
function readEnvelope(text, { key, keyId }, label = '') {
  try { return verifyEnvelope(Buffer.from(text), key, { keyId }).payload; } catch (error) {
    if (error instanceof EnvelopeError) fail(`${label}envelope: ${error.message.replace(/^Envelope /, '')}`);
    throw error;
  }
}

/** Verify a signed envelope and return its parsed mac-app payload. */
export function readMacEnvelope(text, keys, channel) {
  const p = readEnvelope(text, keys);
  const want = (cond, field) => { if (!cond) fail(`payload: bad ${field}`); };
  want(p.schema === 2, 'schema');
  want(p.kind === 'mac-app', 'kind');
  want(p.channel === channel, 'channel');
  want(typeof p.version === 'string' && VERSION.test(p.version), 'version');
  want(typeof p.published === 'string' && !Number.isNaN(Date.parse(p.published)), 'published');
  want(p.arch === 'arm64', 'arch');
  want(typeof p.file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*\.zip$/.test(p.file), 'file');
  want(Number.isSafeInteger(p.size) && p.size > 0 && p.size <= GiB, 'size');
  want(typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256), 'sha256');
  want(typeof p.minMacOS === 'string' && /^\d+(\.\d+){0,2}$/.test(p.minMacOS), 'minMacOS');
  want(p.signing === 'adhoc' || p.signing === 'developer-id', 'signing');
  // Optional (owner 12-03): the DMG of the same app beside the zip in <dl>/channels/<channel>/mac/. Envelopes up to
  // dev.27 have none: the page then offers the zip only. That zip-only page is transition code for a site-only rebuild
  // or a revert while such an envelope is live; make dmg required once no channel can go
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
  want(typeof p.version === 'string' && (VERSION.test(p.version) || /^\d+\.\d+\.\d+-[a-z]+\.\d+\.[a-z0-9]+$/.test(p.version)), 'version');
  want(typeof p.published === 'string' && !Number.isNaN(Date.parse(p.published)), 'published');
  want(typeof p.file === 'string' && /^[A-Za-z0-9][A-Za-z0-9._+-]*\.apk$/.test(p.file), 'file');
  want(Number.isSafeInteger(p.size) && p.size > 0 && p.size <= GiB, 'size');
  want(typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256), 'sha256');
  want(Number.isSafeInteger(p.versionCode) && p.versionCode > 0, 'versionCode');
  want(p.versionName === undefined || (typeof p.versionName === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(p.versionName)), 'versionName');
  want(Number.isSafeInteger(p.minSdk) && p.minSdk >= 21 && p.minSdk <= 99, 'minSdk');
  want(p.certSha256 === undefined || (typeof p.certSha256 === 'string' && /^[0-9a-f]{64}$/.test(p.certSha256)), 'certSha256');
  // Optional: the oldest host Bundle the APK pairs with (V/android/app/build.gradle.kts `minHost`, R/lib/android-pin.sh).
  want(p.minHost === undefined || (typeof p.minHost === 'string' && VERSION.test(p.minHost)), 'minHost');
  return p;
}

/** Verify a signed envelope and return its parsed installer payload (the Linux host installer package). */
export function readInstallerEnvelope(text, keys, channel) {
  const p = readEnvelope(text, keys, 'installer ');
  const want = (cond, field) => { if (!cond) fail(`installer payload: bad ${field}`); };
  want(p.schema === 2, 'schema');
  want(p.kind === 'installer', 'kind');
  want(p.channel === channel, 'channel');
  want(typeof p.version === 'string' && VERSION.test(p.version), 'version');
  want(p.file === `polyforge-host-installer-v${p.version}.tar.gz`, 'file');
  want(Number.isSafeInteger(p.size) && p.size > 0 && p.size <= 64 * 1024 ** 2, 'size');
  want(typeof p.sha256 === 'string' && /^[0-9a-f]{64}$/.test(p.sha256), 'sha256');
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

/** install-linux.sh with the installer package of `channel` pinned. */
export function renderLinuxInstaller({ installer, dl, channel }) {
  const pins = { VERSION: installer.version, FILE: installer.file, SIZE: String(installer.size), SHA256: installer.sha256, DL: dl, CHANNEL: channel };
  const out = readFileSync(join(here, 'install-linux.sh'), 'utf8').replace(/@@([A-Z0-9_]+)@@/g, (_, name) => pins[name] ?? fail(`install-linux.sh: unknown pin ${name}`));
  if (out.includes('@@')) fail('install-linux.sh: unreplaced marker');
  return out;
}

/**
 * The one-line Linux host command of a channel's section; the dev section's makes a 开发版 host (--dev), which the
 * host reads on its first start only.
 */
export const linuxCommand = (site, ch) => `curl -fsSL ${site}/install-linux-${ch}.sh | sudo bash -s --${ch === 'dev' ? ' --dev' : ''} ` +
  '--scheme https --host HOST --port 443 --data-dir /srv/polyforge/data --workspace-dir /srv/polyforge/workspace';

function linuxBlock(ch, installer, site) {
  if (!installer) return '';
  const id = `install-cmd-linux-${ch}`;
  return `
        <div class="host-cmd" id="${ch}-linux-host">
          <p class="step-label">在 Linux 服务器上装主机</p>
          <div class="cmd">
            <code id="${id}">${esc(linuxCommand(site, ch))}</code>
            <button type="button" class="copy" data-copy="${id}" aria-live="polite">复制</button>
          </div>
          <p class="note">把 HOST 换成服务器的域名或 IP，运行时输入主机密钥</p>
        </div>`;
}

const mb = size => (size / 1e6).toFixed(1);
const group = hex => hex.match(/.{1,4}/g).join(' ');

const ANDROID_RELEASE = { 21: '5.0', 22: '5.1', 23: '6.0', 24: '7.0', 25: '7.1', 26: '8.0', 27: '8.1', 28: '9', 29: '10', 30: '11',
  31: '12', 32: '12L', 33: '13', 34: '14', 35: '15', 36: '16' };

const androidHead = sub => `<header class="p-head">
              <svg class="p-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="2.5" width="14" height="19" rx="2.5"/><path d="M10 18.5h4"/></svg>
              <div><h4>Android</h4><p class="p-sub">${sub}</p></div>
            </header>`;
const macHead = sub => `<header class="p-head">
              <svg class="p-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M1.5 19.5h21"/></svg>
              <div><h4>Mac</h4><p class="p-sub">${sub}</p></div>
            </header>`;
const androidMin = apk => ANDROID_RELEASE[apk.minSdk] ? `Android ${ANDROID_RELEASE[apk.minSdk]} 或更新` : `Android API ${apk.minSdk} 或更新`;
const channelLabel = ch => `${LABELS[ch] ?? ch}（${ch} 频道）`;
const channelBadge = ch => BADGES[ch] ? `<span class="badge">${BADGES[ch]}</span>` : '';

/** The Android card of the primary section and its /verify/ section (both empty-state when there is no APK yet). */
function androidBlocks(apk, base) {
  const head = androidHead;
  if (!apk) {
    return { index: `<article id="android" class="platform">
            ${head('App')}
            <p class="placeholder">Android 版尚未发布。</p>
          </article>`, verify: '' };
  }
  const url = esc(`${base}/${apk.file}`), file = esc(apk.file), name = esc(apk.versionName ?? apk.version);
  const envelopeUrl = esc(`${base}/manifest-${apk.version}.json`), envelopeFile = esc(`manifest-${apk.version}.json`);
  const min = androidMin(apk);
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

/** The section of a channel other than the primary one: its Mac (and Android) download, or a not-released note. */
function channelPanel(ch, entry, { dl, site, primary }) {
  const open = `      <section id="${ch}" class="panel panel-${ch}" aria-labelledby="${ch}-title">
        <h3 id="${ch}-title" class="panel-title">${esc(channelLabel(ch))}${channelBadge(ch)}</h3>
`;
  if (!entry) {
    if (primary === 'dev') return `${open}        <div class="empty"><p><strong>${LABELS[ch]}尚未发布。</strong></p></div>
      </section>`;
    return `${open}        <div class="empty">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>
          <p><strong>${LABELS[ch]}尚未发布，可先使用${LABELS[primary]}。</strong></p>
          <label class="button" for="ch-${primary}">查看${LABELS[primary]}</label>
        </div>
      </section>`;
  }
  const { mac, android } = entry;
  const macBase = `${dl}/channels/${ch}/mac`;
  const cmdId = `install-cmd-${ch}`;
  const macCard = `          <article id="${ch}-mac" class="platform platform-mac">
            ${macHead(`版本 <strong>${esc(mac.version)}</strong> · Apple 芯片 · macOS ${esc(mac.minMacOS)} 或更新 · ${mb(mac.dmg ? mac.dmg.size : mac.size)} MB`)}
            <div class="cmd">
              <code id="${cmdId}">${esc(`curl -fsSL ${site}/install-mac-${ch}.sh | sh`)}</code>
              <button type="button" class="copy" data-copy="${cmdId}" aria-live="polite">复制</button>
            </div>
            <p><a class="button primary" href="${esc(mac.dmg ? `${macBase}/latest.dmg` : `${macBase}/latest`)}" download>下载 ${esc(mac.dmg ? mac.dmg.file : mac.file)}</a></p>${mac.dmg ? `
            <p class="note">或下载 <a href="${esc(`${macBase}/latest`)}" download>zip 包</a></p>` : ''}
          </article>`;
  const androidCard = android ? `
          <article id="${ch}-android" class="platform">
            ${androidHead(`版本 <strong>${esc(android.versionName ?? android.version)}</strong> · arm64 · ${androidMin(android)} · ${mb(android.size)} MB`)}
            <p><a class="button primary" href="${esc(`${dl}/channels/${ch}/android/latest`)}" download>下载 Android 版（APK）</a></p>
          </article>` : '';
  return `${open}        <div class="platforms">
${macCard}${androidCard}
        </div>${linuxBlock(ch, entry.installer, site)}
      </section>`;
}

/**
 * CHANNELS: {<channel>: {envelopeText, androidEnvelopeText?}} for the channels that have a live mac envelope; PRIMARY
 * must be one of them.
 */
export function build({ channels, primary = PRIMARY, publicKeyPem, out, dl = 'https://dl.polyforge.silgrid.ai', site = 'https://polyforge.silgrid.ai' }) {
  for (const [name, value] of [['dl-origin', dl], ['site-origin', site]]) {
    let url;
    try { url = new URL(value); } catch { fail(`${name}: not a URL`); }
    if (url.protocol !== 'https:' || url.search || url.hash || url.username || value.endsWith('/')) fail(`${name}: must be https://host[/path] without a trailing slash`);
  }
  const sections = CHANNELS.includes(primary) ? CHANNELS : [...CHANNELS, primary];
  if (!/^[a-z][a-z0-9-]*$/.test(primary)) fail('primary: bad channel name');
  for (const ch of Object.keys(channels ?? {})) if (!sections.includes(ch)) fail(`channel ${ch}: not one of ${sections.join(', ')}`);
  if (!channels?.[primary]) fail(`primary channel ${primary}: no mac envelope`);
  const keys = keyInfo(publicKeyPem, keyNameFor(primary));
  const read = Object.fromEntries(Object.entries(channels).map(([ch, given]) => [ch, {
    mac: readMacEnvelope(given.envelopeText, keys, ch),
    android: given.androidEnvelopeText === undefined ? null : readAndroidEnvelope(given.androidEnvelopeText, keys, ch),
    installer: given.installerEnvelopeText === undefined ? null : readInstallerEnvelope(given.installerEnvelopeText, keys, ch),
  }]));
  const channel = primary;
  const { mac, android } = read[primary];
  let existing = [];
  try { existing = readdirSync(out); } catch { /* created below */ }
  if (existing.length) fail(`out: ${out} is not empty`);

  const installers = Object.fromEntries(Object.entries(read).map(([ch, r]) => [ch, renderInstaller({ mac: r.mac, keys, dl, channel: ch })]));
  const installerShas = Object.fromEntries(Object.entries(installers).map(([ch, body]) => [ch, createHash('sha256').update(body).digest('hex')]));
  const linuxInstallers = Object.fromEntries(Object.entries(read).filter(([, r]) => r.installer)
    .map(([ch, r]) => [ch, renderLinuxInstaller({ installer: r.installer, dl, channel: ch })]));
  const installer = installers[primary];
  const installerSha = installerShas[primary];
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
    primaryGate: primary === 'dev' ? ' data-dev-channel hidden' : '',
    heroChannel: primary === 'dev' ? '选择频道查看下载' : `<span class="dot" aria-hidden="true"></span>${esc(channelLabel(channel))} ${esc(mac.version)}<span class="eb-date"> · ${esc(mac.published.slice(0, 10))}</span>`,
    footerChannel: primary === 'dev' ? 'Polyforge' : `${esc(channelLabel(channel))} ${esc(mac.version)}`,
    channelLabel: esc(channelLabel(channel)),
    channelBadge: channelBadge(channel),
    channelTabs: sections.map(ch => `        <label class="ch-tab"${ch === 'dev' ? ' data-dev-channel hidden' : ''}><input type="radio" name="channel" id="ch-${ch}" value="${ch}"${ch === (primary === 'dev' ? 'rc' : primary) ? ' checked' : ''}><span>${LABELS[ch] ?? ch}<small>${ch}</small></span></label>`).join('\n'),
    otherPanels: sections.filter(ch => ch !== primary).map(ch => channelPanel(ch, read[ch], { dl, site, primary }).replace(`id="${ch}" class="panel`, `id="${ch}"${ch === 'dev' ? ' data-dev-channel hidden' : ''} class="panel`)).join('\n'),
    channelInstallerRows: Object.keys(read).filter(ch => sections.includes(ch)).sort((a, b) => sections.indexOf(a) - sections.indexOf(b))
      .map(ch => `\n  <tr><th>${esc(channelLabel(ch))}</th><td><a href="/install-mac-${ch}.sh">${esc(`${site}/install-mac-${ch}.sh`)}</a><br><code class="fp">${installerShas[ch]}</code></td></tr>`).join(''),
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
    keyUrl: esc(`${dl}/keys/${keyNameFor(primary)}.pem`),
    keyFile: esc(`${keyNameFor(primary)}.pem`),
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
    linuxHost: linuxBlock(primary, read[primary].installer, site),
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
  const kit = exportKit(join(here, '..', 'workstation', 'migrate-v02'));
  const files = {
    'index.html': page('index.html'),
    'verify/index.html': page('verify.html'),
    '404.html': page('404.html'),
    'style.css': src('style.css'),
    'copy.js': src('copy.js'),
    'dev-channel.js': src('dev-channel.js'),
    'favicon.svg': src('favicon.svg'),
    'install-mac.sh': installer,
    ...Object.fromEntries(Object.entries(installers).map(([ch, body]) => [`install-mac-${ch}.sh`, body])),
    [kitPath(kit.sha256)]: kit.bytes,
    ...Object.fromEntries(Object.entries(linuxInstallers).map(([ch, body]) => [`install-linux-${ch}.sh`, body])),
  };
  mkdirSync(out, { recursive: true });
  const sums = [];
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), body, { flag: 'wx' });
    sums.push(`${createHash('sha256').update(body).digest('hex')}  ${name}`);
  }
  for (const name of Object.keys(files)) if (name.startsWith('install-')) chmodSync(join(out, name), 0o644);
  writeFileSync(join(out, 'SHA256SUMS'), `${sums.sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join('\n')}\n`, { flag: 'wx' });
  return { mac, android, channels: read, keyId: keys.keyId, fingerprint: keys.fingerprint, installerSha, installerShas, files: Object.keys(files) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const usage = 'Usage: node site/build.mjs --mac-envelope CH=FILE ... [--android-envelope CH=FILE ...] [--installer-envelope CH=FILE ...] --public-key PEM --out DIR [--primary rc] [--dl-origin URL] [--site-origin URL]';
  let values;
  try {
    ({ values } = parseArgs({ options: { 'mac-envelope': { type: 'string', multiple: true }, 'android-envelope': { type: 'string', multiple: true },
      'installer-envelope': { type: 'string', multiple: true },
      'public-key': { type: 'string' }, out: { type: 'string' }, primary: { type: 'string', default: PRIMARY },
      'dl-origin': { type: 'string', default: 'https://dl.polyforge.silgrid.ai' },
      'site-origin': { type: 'string', default: 'https://polyforge.silgrid.ai' } } }));
  } catch { console.error(usage); process.exit(2); }
  if (!values['mac-envelope'] || !values['public-key'] || !values.out) { console.error(usage); process.exit(2); }
  // CH=FILE pairs, one per channel
  const pairs = (list, what) => {
    const map = {};
    for (const item of list ?? []) {
      const at = item.indexOf('=');
      if (at < 1 || item.slice(0, at) in map) { console.error(`${usage}\n--${what}-envelope: want one CH=FILE per channel, got ${item}`); process.exit(2); }
      map[item.slice(0, at)] = readFileSync(item.slice(at + 1), 'utf8');
    }
    return map;
  };
  try {
    const macs = pairs(values['mac-envelope'], 'mac'), androids = pairs(values['android-envelope'], 'android');
    const linuxes = pairs(values['installer-envelope'], 'installer');
    for (const ch of Object.keys(androids)) if (!(ch in macs)) throw new BuildError(`android envelope of ${ch} without its mac envelope`);
    for (const ch of Object.keys(linuxes)) if (!(ch in macs)) throw new BuildError(`installer envelope of ${ch} without its mac envelope`);
    const channels = Object.fromEntries(Object.entries(macs).map(([ch, envelopeText]) => [ch,
      { envelopeText, androidEnvelopeText: androids[ch], installerEnvelopeText: linuxes[ch] }]));
    const result = build({ channels, primary: values.primary, publicKeyPem: readFileSync(values['public-key'], 'utf8'),
      out: values.out, dl: values['dl-origin'], site: values['site-origin'] });
    console.log(JSON.stringify({ version: result.mac.version, file: result.mac.file, android: result.android?.file ?? null, keyId: result.keyId,
      installMacSha256: result.installerSha, installers: result.installerShas, files: result.files }));
  } catch (error) {
    if (!(error instanceof BuildError)) throw error;
    console.error(`site build: ${error.message}`);
    process.exit(1);
  }
}
