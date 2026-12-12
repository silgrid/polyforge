#!/usr/bin/env node
// Dev-machine side of the distribution channel (plan-distribution v2 §4): builds the upload of one release, signs
// every envelope in this one process (Ed25519 private key on stdin only, via envelope.mjs), and recomputes the
// retained set independently of pf-channel (prune-vm asserts pf-channel's deletion list never touches it).
//
//   node stage.mjs build --input ITEMS.json --mirror ROOT --out DIR --run RUN --envelope ENVELOPE_MJS
//                        --key-name NAME --public-key PEM [--published UTC] [--site-builder BUILD_MJS] < PRIVATE_KEY_PEM
//   node stage.mjs site --mirror ROOT --channel CH --out DIR --run RUN --site-builder BUILD_MJS --public-key PEM
//   node stage.mjs retain --root ROOT --channel CH
//   node stage.mjs verify-tree --root ROOT --channel CH --envelope ENVELOPE_MJS --public-key PEM
//
// ROOT is a pf-channel root (the mirror R/../mirror/root, a rehearsal copy): dl/channels/<ch>/…, ledger.tsv.
// ITEMS.json: {"channel","version","items":[…]} where an item is one of
//   {"kind":"mac-app"|"android-apk"|"base"|"installer","file":"/abs/path","name"?:…,"payload"?:{extra fields}}
//        a base item names its "arch":"amd64"|"arm64" (base/<arch>, payload platform linux/<arch>): amd64 is the Linux host
//        image the installer pins, arm64 the Mac's, which the Mac app downloads (MACSPLIT, dev.31)
//        a mac-app item may add "dmg":"/abs/<name>.dmg" (owner 2026-12-03): uploaded to mac/ beside the zip and named
//        in the payload as dmg {file, size, sha256} (pf-channel references it like the zip: promote, prune, latest.dmg)
//   {"kind":"aihub","arch":"amd64"|"arm64","file":"/abs/polyforge-aihub-<v>-<arch>.tar.zst","deploy":"/abs/polyforge-aihub-deploy-<v>.tar.gz",
//    "payload":{"imageId":"sha256:…","manifestDigest":"sha256:…","aihub":{"sha256":…}}}
//        a shared AIHub (polyforge#302): its image archive (aihub/<arch>, payload platform linux/<arch>) and its deploy
//        package beside it, named in the payload as deploy {file, size, sha256}; aihub.sha256 is the image's aihub
//        executable, the same bytes as the Bundle's built-in AIHub (the trust-chain gate compares them)
//   {"kind":"bundle","arch":"arm64"|"amd64","components":[{"name","file","expanded"}],"payload"?:{"requires":{"base":1}}}
//   {"kind":"bundle-envelope","arch","envelope":"/abs/manifest-<v>.json","components":"/abs/dir"}
//        a Bundle envelope signed by package.mjs (M on: its payload carries requires.base and every component's tree),
//        uploaded byte for byte, never re-signed (the seed's .release.json is the same bytes); verified here with the
//        public key (kind bundle, channel, version, platform linux/<arch>, the run's published), its components
//        <dir>/<name>.zip must have the payload's sha256 and size and go to blobs/sha256/<sha256>
//   {"kind":"native-host","platform":"linux/amd64","minClient":"…","file":"/abs/host.tar","envelope":"/abs/manifest.json"}
//        a pre-signed native host: verify the tar and preserve both files under bundle/<platform-slug> on release or rc
//   {"kind":"deps","file":"/abs/path","name"?:…}            (deps/amd64, pinned by an installer; no manifest)
//   {"kind":"site","file":"/abs/path","path":"install-mac.sh"}   (home page file, replaced last)
//   {"kind":"key","file":"/abs/public.pem","name":"dev.pem"}      (dl/keys/dev.pem, the one key of release, rc, dev; immutable)
// --site-builder: after every envelope is signed (and before anything is written), the home page is built from them by
// V/site/build.mjs (siteBuilderArgv: for each of release, rc and dev its mac, android and installer envelope, this upload's for
// the channel it publishes, else the mirror's live one, when there is one; the test channel's page shows only test) and
// every file it writes but SHA256SUMS joins the upload as site/<path> (replaced last). One
// process, one signing: the page and install-mac.sh pin the very envelope that goes up with them (PUB's two passes).
// A site file pf-channel published (the mirror's ledger) that this build no longer writes is removed: PROMOTE.json
// remove [site/<path>], plan.json site.remove [<path>] (b8, dev.31; managedSite below).
// Output DIR: upload/PROMOTE.json + upload/files/<root-relative path>, payloads/, plan.json.
//
// site (home page only; replaces PUBREL's site-only.sh): no key, no signing, no envelope, no index. The page is built
// by BUILD_MJS from the mirror's live mac, android and installer envelopes (siteBuilderArgv), which BUILD_MJS verifies with PEM;
// every built file is compared with the mirror's live site/<path> and only the changed and new ones are uploaded. The
// run's version is the live index's (pf-channel needs one; site files carry none and promote checks no version for
// them). plan.json: {run, channel, version, siteOnly: true, noop, pointers: {site/<path>: sha256}, files: {},
// site: {changed, added, unchanged, remove, liveOnly}}: of the live files the build no longer writes, remove are the
// ones pf-channel published (deleted by this run: PROMOTE.json remove), liveOnly the others (the provisioned
// placeholder, a hand-placed file: never deleted). Nothing changed and nothing to remove: plan.json with noop true and no
// upload/ (pf-channel refuses an empty run).
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, lstatSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareReleaseVersions, parseReleasePayloadVersion } from '../../../../packages/shared/src/release-order.mjs';
import { nativeFilename, verifyNativeTar } from '../../../../apps/workstation/bundle/native-layout.mjs';

export const KEEP_VERSIONS = 5;
// The channels a release may publish: the public ones and the kit's rehearsal channel (pf-channel CHANNELS agrees).
export const CHANNELS = ['release', 'rc', 'dev', 'test'];
// The home page's download sections, and the order in which one becomes its primary (hero buttons, install-mac.sh):
// the first that has a mac envelope, so a page still builds while the preview channel has no Mac app yet.
export const SITE_CHANNELS = ['release', 'rc', 'dev'];
export const SITE_PRIMARY_ORDER = ['rc', 'release', 'dev'];
const NATIVE_PLATFORMS = { 'bundle/linux-amd64': 'linux/amd64', 'bundle/linux-arm64': 'linux/arm64', 'bundle/darwin-arm64': 'darwin/arm64' };
export const SERIES = { 'bundle/arm64': 'bundle', 'bundle/amd64': 'bundle', 'base/amd64': 'base', 'base/arm64': 'base',
  'aihub/amd64': 'aihub', 'aihub/arm64': 'aihub', installer: 'installer', mac: 'mac-app', android: 'android-apk',
  ...Object.fromEntries(Object.keys(NATIVE_PLATFORMS).map(series => [series, 'native-host'])) };
const SERIES_OF_KIND = { 'mac-app': 'mac', 'android-apk': 'android', base: 'base/', aihub: 'aihub/', installer: 'installer' };
const ARCH_KINDS = new Set(['base', 'aihub']);   // one series per arch: <kind>/<arch>, payload platform linux/<arch>
const RESERVED = new Set(['schema', 'kind', 'channel', 'version', 'published', 'file', 'size', 'sha256', 'components', 'platform', 'dmg', 'deploy']);
const imageDigest = /^sha256:[0-9a-f]{64}$/;
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const sitePattern = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}(\/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}){0,7}$/;
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

const fail = message => { throw new Error(message); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function sha256File(path) {
  const hash = createHash('sha256');
  hash.update(readFileSync(path));
  return hash.digest('hex');
}

// ------------------------------------------------------------------ version order (not admission)
export function versionCmp(a, b) {
  for (const version of [a, b]) {
    if (!versionPattern.test(version)) fail(`invalid version ${JSON.stringify(version)}`);
  }
  const left = parseReleasePayloadVersion(a), right = parseReleasePayloadVersion(b);
  if (left && right) return compareReleaseVersions(a, b);

  // Compare a development anchor against compatibility spellings before breaking a tie.
  return compareSemVer(left?.anchor ?? a, right?.anchor ?? b)
    || (left?.development ? -1 : right?.development ? 1 : 0);
}

function compareSemVer(a, b) {
  const parse = v => {
    const [, major, minor, patch, pre] = versionPattern.exec(v);
    return { core: [major, minor, patch].map(BigInt), pre: pre ? pre.slice(1).split('.') : null };
  };
  const x = parse(a), y = parse(b);
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    if (i >= x.pre.length) return -1;
    if (i >= y.pre.length) return 1;
    const p = x.pre[i], q = y.pre[i], pn = /^[0-9]+$/.test(p), qn = /^[0-9]+$/.test(q);
    if (pn && qn) { if (BigInt(p) !== BigInt(q)) return BigInt(p) < BigInt(q) ? -1 : 1; }
    else if (pn !== qn) return pn ? -1 : 1;
    else if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}

// ------------------------------------------------------------------ reading a pf-channel root
const decodePayload = bytes => JSON.parse(Buffer.from(JSON.parse(bytes).payload, 'base64'));

export function ledgerRows(root) {
  const path = join(root, 'ledger.tsv');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').filter(l => l && !l.startsWith('#')).map(l => {
    const c = l.split('\t');
    if (c.length !== 7) fail(`malformed ledger line: ${l}`);
    return { path: c[0], sha256: c[1], kind: c[2], version: c[3], published: c[4], pruned: c[5], run: c[6] };
  });
}

// managedSite(ROOT): the site files pf-channel published and still serves in a pf-channel root (the mirror): the last
// ledger.tsv row of the path is a write (pruned '-') and the file on disk has that row's sha256, as {path under site/:
// sha256}. Only these may be removed when a page build stops writing them; pf-channel checks the same again. A published
// export skill (export-v02/<sha256>.tar, site/build.mjs) is not among them: hosts of older releases still name it.
export const KEPT_SITE_DIR = 'export-v02/';
function managedSite(root) {
  let text;
  try { text = readFileSync(join(root, 'ledger.tsv'), 'utf8'); } catch { return {}; }
  const last = {};
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [path, sha, , , , pruned] = line.split('\t');
    if (path.startsWith('site/') && !path.startsWith(`site/${KEPT_SITE_DIR}`)) last[path] = pruned === '-' ? sha : null;
  }
  const out = {};
  for (const [path, sha] of Object.entries(last)) {
    const full = join(root, path);
    if (sha && existsSync(full) && sha256File(full) === sha) out[path.slice('site/'.length)] = sha;
  }
  return out;
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

/** {series: {version: payload}} of the manifests present in ROOT for CHANNEL, plus the live pointer versions. */
export function channelState(root, channel) {
  const manifests = {}, live = {};
  for (const series of Object.keys(SERIES)) {
    const dir = join(root, 'dl', 'channels', channel, series);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      const m = /^manifest-(.+)\.json$/.exec(name);
      if (m) (manifests[series] ??= {})[m[1]] = decodePayload(readFileSync(join(dir, name)));
    }
    if (existsSync(join(dir, 'manifest.json'))) live[series] = decodePayload(readFileSync(join(dir, 'manifest.json'))).version;
  }
  const index = join(root, 'dl', 'channels', channel, 'index.json');
  return { manifests, live, indexVersion: existsSync(index) ? decodePayload(readFileSync(index)).version : null };
}

function nativeRef(channel, series, payload) {
  const { schema, kind, version, platform, minClient, sha256 } = payload;
  if (!['release', 'rc'].includes(channel) || payload.channel !== channel) fail('native-host channel mismatch');
  if (schema !== 1 || kind !== 'native-host' ||
      Object.keys(payload).sort().join() !== 'channel,kind,minClient,platform,published,schema,sha256,version') fail('invalid native-host schema');
  if (!Object.hasOwn(NATIVE_PLATFORMS, series) || platform !== NATIVE_PLATFORMS[series]) fail('native-host platform mismatch');
  if (!['stable', 'rc'].includes(parseReleasePayloadVersion(version)?.kind) || !parseReleasePayloadVersion(minClient)) fail('invalid native-host version or minClient');
  if (typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]+$/.test(sha256)) fail('invalid native-host SHA-256');
  const [os, arch] = platform.split('/');
  return `dl/channels/${channel}/${series}/${version}/${nativeFilename(version, arch, os)}`;
}

function verifyNativeArtifact(path, payload) {
  const { release } = verifyNativeTar(path, payload.sha256);
  if (release.version !== payload.version || release.platform !== payload.platform || release.minClient !== payload.minClient) {
    fail('native tar metadata mismatch (version, platform or minClient)');
  }
}

/** Root-relative files a manifest needs; native-host signs only the digest, not a size. */
export function refsOf(channel, series, payload) {
  const refs = {};
  const c = `dl/channels/${channel}`;
  if (Object.hasOwn(NATIVE_PLATFORMS, series)) refs[nativeRef(channel, series, payload)] = [payload.sha256];
  else if (series.startsWith('bundle/')) for (const comp of payload.components) refs[`${c}/blobs/sha256/${comp.sha256}`] = [comp.sha256, comp.size];
  else refs[`${c}/${series}/${payload.file}`] = [payload.sha256, payload.size];
  if (series === 'mac' && payload.dmg) refs[`${c}/mac/${payload.dmg.file}`] = [payload.dmg.sha256, payload.dmg.size];
  if (series.startsWith('aihub/')) refs[`${c}/${series}/${payload.deploy.file}`] = [payload.deploy.sha256, payload.deploy.size];
  if (series === 'installer') {
    if (payload.base) refs[`${c}/base/amd64/${payload.base.file}`] = [payload.base.sha256, payload.base.size];
    if (payload.caddy) refs[`${c}/deps/amd64/${payload.caddy.file}`] = [payload.caddy.sha256, payload.caddy.size];
  }
  return refs;
}

/**
 * The retained set (plan v2 §4.3), computed from MANIFESTS ({series: {version: payload}}), LIVE ({series: version})
 * and HISTORY ({series: [pointer versions in ledger order]}): per series the newest 5 ∪ live ∪ previous live; plus
 * every file those manifests reference (blobs across arches, installer pins). Returns {retained, keep:Set}.
 */
export function retainedSet(channel, manifests, live, history) {
  const retained = {}, keep = new Set();
  for (const series of Object.keys(SERIES)) {
    const versions = Object.keys(manifests[series] ?? {});
    if (!versions.length) continue;
    const ordered = versions.sort((a, b) => versionCmp(b, a));
    const chosen = new Set(ordered.slice(0, KEEP_VERSIONS));
    const cur = live[series] ?? null;
    const prev = [...(history[series] ?? [])].reverse().find(v => v !== cur) ?? null;
    for (const v of [cur, prev]) if (v && manifests[series][v]) chosen.add(v);
    retained[series] = [...chosen].sort((a, b) => versionCmp(b, a));
    for (const v of chosen) {
      keep.add(`dl/channels/${channel}/${series}/manifest-${v}.json`);
      for (const ref of Object.keys(refsOf(channel, series, manifests[series][v]))) keep.add(ref);
    }
  }
  return { retained, keep };
}

function pointerHistory(rows, channel) {
  const history = {};
  for (const series of Object.keys(SERIES)) {
    const path = `dl/channels/${channel}/${series}/manifest.json`;
    history[series] = rows.filter(r => r.path === path && r.pruned === '-' && r.version !== '-').map(r => r.version);
  }
  return history;
}

export function retainFromRoot(root, channel) {
  const { manifests, live } = channelState(root, channel);
  const { retained, keep } = retainedSet(channel, manifests, live, pointerHistory(ledgerRows(root), channel));
  return { channel, live, retained, keep: [...keep].sort() };
}

// ------------------------------------------------------------------ build
function options(args, known) {
  const named = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = args[i]?.startsWith('--') ? args[i].slice(2) : null;
    if (!name || !known.includes(name) || i + 1 >= args.length || name in named) fail(`bad argument ${args[i]}`);
    named[name] = args[i + 1];
  }
  return named;
}

async function readStdin(limit) {
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) fail('private key input too large');
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

function utcNow() { return new Date().toISOString().slice(0, 19) + 'Z'; }

async function build(args) {
  const o = options(args, ['input', 'mirror', 'out', 'run', 'envelope', 'key-name', 'public-key', 'published', 'site-builder']);
  for (const name of ['input', 'mirror', 'out', 'run', 'envelope', 'key-name', 'public-key']) if (!o[name]) fail(`--${name} is required`);
  if (!/^[0-9]{8}T[0-9]{6}Z-[a-z0-9][a-z0-9-]{0,47}$/.test(o.run)) fail(`invalid run name ${o.run}`);
  if (existsSync(o.out)) fail(`${o.out} already exists: a stage is never rebuilt in place`);
  const { createEnvelope, verifyEnvelope, keyIdFor } = await import(pathToFileURL(o.envelope).href);
  const input = JSON.parse(readFileSync(o.input, 'utf8'));
  const { channel, version } = input;
  if (!CHANNELS.includes(channel)) fail(`channel ${channel} not allowed`);
  if (!versionPattern.test(version ?? '')) fail(`invalid version ${version}`);
  if (!Array.isArray(input.items) || !input.items.length) fail('items must be a non-empty list');
  const published = o.published ?? input.published ?? utcNow();
  const publicPem = readFileSync(o['public-key']);
  const keyId = keyIdFor(publicPem, o['key-name']);

  const rows = ledgerRows(o.mirror);
  const ledgerSha = path => { const h = rows.filter(r => r.path === path); return h.length && h.at(-1).pruned === '-' ? h.at(-1).sha256 : null; };
  const everOther = (path, sha) => rows.some(r => r.path === path && r.sha256 !== sha);
  const state = channelState(o.mirror, channel);
  const c = `dl/channels/${channel}`;
  const upload = {};   // root-relative path -> {source?: path, bytes?: Buffer, sha256, size}
  const addFile = (rel, source, verifiedSha256) => {
    const st = statSync(source);
    if (!st.isFile()) fail(`${source} is not a regular file`);
    const entry = { source, sha256: verifiedSha256 ?? sha256File(source), size: st.size, verifiedSha256 };
    const published_ = ledgerSha(rel);
    if (published_ === entry.sha256) return entry;          // already on the channel: not uploaded again
    if (published_ || everOther(rel, entry.sha256)) fail(`${rel}: the channel already has other bytes under this name`);
    if (upload[rel] && upload[rel].sha256 !== entry.sha256) fail(`${rel}: staged twice with different bytes`);
    upload[rel] = entry;
    return entry;
  };
  const extras = payload => {
    for (const key of Object.keys(payload ?? {})) if (RESERVED.has(key)) fail(`payload field ${key} is set by stage`);
    return payload ?? {};
  };

  const payloads = {};   // series -> payload object
  const signed = {};     // series -> envelope bytes signed elsewhere, uploaded as they are
  const siteFiles = [];
  for (const item of input.items) {
    const name = item.name ?? (item.file ? basename(item.file) : null);
    if (item.kind === 'native-host') {
      const series = Object.keys(NATIVE_PLATFORMS).find(s => NATIVE_PLATFORMS[s] === item.platform);
      if (!series) fail('expected a supported native-host platform');
      if (payloads[series]) fail(`two ${series} items`);
      if (o['key-name'] !== 'dev') fail('native-host requires the channel key name dev');
      const bytes = readFileSync(item.envelope);
      const { payload, payloadBytes: raw } = verifyEnvelope(bytes, publicPem, { keyId, channel, version, kind: 'native-host' });
      if (payload.minClient !== item.minClient || payload.published !== published) fail('native-host minClient or published mismatch');
      const ref = nativeRef(channel, series, payload);
      verifyNativeArtifact(item.file, payload);
      addFile(ref, item.file, payload.sha256);
      payloads[series] = payload;
      signed[series] = { bytes, raw };
    } else if (item.kind === 'bundle') {
      if (!['arm64', 'amd64'].includes(item.arch)) fail('bundle arch must be arm64 or amd64');
      const series = `bundle/${item.arch}`;
      if (payloads[series]) fail(`two ${series} items`);
      if (!Array.isArray(item.components) || !item.components.length) fail('bundle without components');
      const components = item.components.map(comp => {
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(comp.name ?? '') || !Number.isSafeInteger(comp.expanded)) fail('component needs name and expanded');
        const sha = sha256File(comp.file);
        const entry = addFile(`${c}/blobs/sha256/${sha}`, comp.file);
        return { name: comp.name, sha256: entry.sha256, size: entry.size, expanded: comp.expanded };
      });
      payloads[series] = { schema: 2, kind: 'bundle', channel, version, platform: `linux/${item.arch}`, published, ...extras(item.payload), components };
    } else if (item.kind === 'bundle-envelope') {
      if (!['arm64', 'amd64'].includes(item.arch)) fail('bundle arch must be arm64 or amd64');
      const series = `bundle/${item.arch}`;
      if (payloads[series]) fail(`two ${series} items`);
      const bytes = readFileSync(item.envelope);
      const { payload, payloadBytes: raw } = verifyEnvelope(bytes, publicPem, { keyId, channel, version });
      if (payload.kind !== 'bundle' || payload.platform !== `linux/${item.arch}` || payload.published !== published) {
        fail(`${item.envelope}: kind ${payload.kind}, platform ${payload.platform}, published ${payload.published} (want bundle, linux/${item.arch}, ${published})`);
      }
      if (!Array.isArray(payload.components) || payload.components.map(x => x.name).join() !== 'pf,runtime,station,web,workflows') fail(`${item.envelope}: components`);
      for (const comp of payload.components) {
        const entry = addFile(`${c}/blobs/sha256/${comp.sha256}`, join(item.components, `${comp.name}.zip`));
        if (entry.sha256 !== comp.sha256 || entry.size !== comp.size) fail(`${item.components}/${comp.name}.zip is not the signed component`);
      }
      payloads[series] = payload;
      signed[series] = { bytes, raw };
    } else if (SERIES_OF_KIND[item.kind]) {
      const perArch = ARCH_KINDS.has(item.kind);
      if (perArch ? !['amd64', 'arm64'].includes(item.arch) : item.arch !== undefined) fail(`${item.kind}: arch ${item.arch}`);
      const series = perArch ? `${item.kind}/${item.arch}` : SERIES_OF_KIND[item.kind];
      if (payloads[series]) fail(`two ${series} items`);
      if (!namePattern.test(name ?? '') || name.startsWith('manifest')) fail(`invalid file name ${name}`);
      if (item.kind === 'aihub' && name !== `polyforge-aihub-${version}-${item.arch}.tar.zst`) fail(`aihub: file name ${name} (want polyforge-aihub-${version}-${item.arch}.tar.zst)`);
      if (item.kind !== 'aihub' && item.deploy !== undefined) fail(`${item.kind}: only an aihub item carries a deploy package`);
      const entry = addFile(`${c}/${series}/${name}`, item.file);
      const platform = perArch ? { platform: `linux/${item.arch}` } : {};
      let deploy = {};
      if (item.kind === 'aihub') {
        const extra = item.payload ?? {};
        if (!imageDigest.test(extra.imageId ?? '') || !imageDigest.test(extra.manifestDigest ?? '') || !/^[0-9a-f]{64}$/.test(extra.aihub?.sha256 ?? '')) {
          fail(`${series}: payload needs imageId and manifestDigest (sha256:<64 hex>) and aihub.sha256 (64 hex)`);
        }
        if (typeof item.deploy !== 'string') fail(`${series}: no deploy package`);
        const kitName = basename(item.deploy);
        if (kitName !== `polyforge-aihub-deploy-${version}.tar.gz`) fail(`${series}: deploy package ${kitName} (want polyforge-aihub-deploy-${version}.tar.gz)`);
        const kit = addFile(`${c}/${series}/${kitName}`, item.deploy);
        deploy = { deploy: { file: kitName, size: kit.size, sha256: kit.sha256 } };
      }
      let dmg = {};
      if (item.dmg !== undefined) {
        if (item.kind !== 'mac-app') fail(`${item.kind}: only a mac-app item carries a dmg`);
        const dmgName = basename(item.dmg);
        if (!namePattern.test(dmgName) || !dmgName.endsWith('.dmg')) fail(`invalid dmg file name ${dmgName}`);
        const dmgEntry = addFile(`${c}/mac/${dmgName}`, item.dmg);
        dmg = { dmg: { file: dmgName, size: dmgEntry.size, sha256: dmgEntry.sha256 } };
      }
      payloads[series] = { schema: 2, kind: item.kind, channel, version, published, ...platform, ...extras(item.payload), file: name, size: entry.size, sha256: entry.sha256, ...dmg, ...deploy };
    } else if (item.kind === 'deps') {
      if (!namePattern.test(name ?? '')) fail(`invalid deps file name ${name}`);
      addFile(`${c}/deps/amd64/${name}`, item.file);
    } else if (item.kind === 'key') {
      if (name !== 'dev.pem') fail(`invalid key file name ${name}`);
      addFile(`dl/keys/${name}`, item.file);
    } else if (item.kind === 'site') {
      if (!sitePattern.test(item.path ?? '')) fail(`invalid site path ${item.path}`);
      siteFiles.push(item);
    } else fail(`unknown item kind ${item.kind}`);
  }
  // Every reference of every new manifest is staged here or already published with that sha256.
  for (const [series, payload] of Object.entries(payloads)) {
    for (const [ref, [sha]] of Object.entries(refsOf(channel, series, payload))) {
      if (!(upload[ref]?.sha256 === sha || ledgerSha(ref) === sha)) fail(`${series}: ${ref} is neither staged nor published with sha256 ${sha}`);
    }
    if (state.live[series] && versionCmp(version, state.live[series]) <= 0) fail(`${series}: live is ${state.live[series]}, ${version} is not newer`);
  }
  if (state.indexVersion && versionCmp(version, state.indexVersion) <= 0) fail(`index: live is ${state.indexVersion}, ${version} is not newer`);

  // Post-promote state for the index: mirror manifests + new ones; live pointers moved; ledger history extended.
  const manifests = structuredClone(state.manifests), live = { ...state.live };
  const history = pointerHistory(rows, channel);
  for (const [series, payload] of Object.entries(payloads)) {
    (manifests[series] ??= {})[version] = payload;
    live[series] = version;
    (history[series] ??= []).push(version);
  }
  const { retained } = retainedSet(channel, manifests, live, history);
  const index = { schema: 2, kind: 'channel-index', channel, version, published, live, retained };

  // Sign everything in this process; nothing is written unless every envelope signs.
  const { createPrivateKey } = await import('node:crypto');
  let privateKey;
  try { privateKey = createPrivateKey(await readStdin(8192)); } catch { fail('expected an Ed25519 private key PEM on standard input'); }
  const envelopes = {};
  const payloadBytes = {};
  // Compact JSON (no whitespace, no newline): the signed bytes every reader parses (V/site/README.md, install-mac.sh).
  for (const [series, payload] of Object.entries(payloads)) {
    if (!signed[series]) payloadBytes[`${c}/${series}/manifest-${version}.json`] = Buffer.from(JSON.stringify(payload));
  }
  payloadBytes[`${c}/index.json`] = Buffer.from(JSON.stringify(index));
  for (const [rel, bytes] of Object.entries(payloadBytes)) envelopes[rel] = createEnvelope(bytes, privateKey, o['key-name']);
  // Verify with the public key given: proves the stdin key is that key (the test channel never gets the real key).
  for (const [rel, bytes] of Object.entries(envelopes)) {
    const got = verifyEnvelope(bytes, publicPem, { keyId, channel, version });
    if (!got.payloadBytes.equals(payloadBytes[rel])) fail(`${rel}: verified payload differs`);
  }
  for (const [series, { bytes, raw }] of Object.entries(signed)) {
    const rel = `${c}/${series}/manifest-${version}.json`;
    envelopes[rel] = bytes;
    payloadBytes[rel] = raw;
  }
  for (const [series] of Object.entries(payloads)) {
    const rel = `${c}/${series}/manifest-${version}.json`;
    upload[rel] = { bytes: envelopes[rel] };
    upload[`${c}/${series}/manifest.json`] = { bytes: envelopes[rel] };
  }
  if (o['site-builder']) {
    const temp = mkdtempSync(join(tmpdir(), 'stage-site-'));
    try {
      const own = (ch, series) => ch === channel ? envelopes[`${c}/${series}/manifest-${version}.json`] : undefined;
      const argv = siteBuilderArgv(o['site-builder'], o['public-key'], o.mirror, channel, temp, own);
      execFileSync(process.execPath, argv, { stdio: ['ignore', 'ignore', 'inherit'] });
      const site = join(temp, 'site');
      for (const full of listFiles(site)) {
        const path = relative(site, full);
        if (path === 'SHA256SUMS') continue;
        if (!sitePattern.test(path)) fail(`site builder wrote ${path}`);
        if (siteFiles.some(item => item.path === path)) fail(`site/${path} given twice`);
        upload[`site/${path}`] = { bytes: readFileSync(full) };
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  upload[`${c}/index.json`] = { bytes: envelopes[`${c}/index.json`] };
  for (const item of siteFiles) upload[`site/${item.path}`] = { source: item.file };
  // A page build: the published site files it no longer writes go (managedSite).
  const remove = o['site-builder'] ? Object.keys(managedSite(o.mirror)).filter(path => !(`site/${path}` in upload)).sort() : [];

  mkdirSync(join(o.out, 'payloads'), { recursive: true });
  const items = [];
  for (const [rel, entry] of Object.entries(upload)) {
    const dest = join(o.out, 'upload', 'files', rel);
    mkdirSync(dirname(dest), { recursive: true });
    if (entry.bytes) writeFileSync(dest, entry.bytes, { flag: 'wx', mode: 0o644 });
    else copyFileSync(entry.source, dest);
    const bytes = readFileSync(dest);
    const digest = sha256(bytes);
    if (entry.verifiedSha256 && digest !== entry.verifiedSha256) fail(`${rel}: staged native tar SHA-256 mismatch`);
    items.push({ path: rel, sha256: digest, size: bytes.length });
  }
  // payloads/<series with / as ->-<file>: bundle-amd64-manifest-<v>.json and base-amd64-… must not share a name.
  for (const [rel, bytes] of Object.entries(payloadBytes)) {
    const series = relative(c, dirname(rel)).replaceAll('/', '-') || channel;
    writeFileSync(join(o.out, 'payloads', `${series}-${basename(rel)}`), bytes, { flag: 'wx' });
  }
  writeFileSync(join(o.out, 'upload', 'PROMOTE.json'), JSON.stringify({ schema: 1, run: o.run, channel, version, items,
    ...(remove.length && { remove: remove.map(path => `site/${path}`) }) }, null, 1) + '\n');
  const pointers = Object.fromEntries(items.filter(i => /(\/manifest\.json|\/index\.json)$/.test(i.path) || i.path.startsWith('site/')).map(i => [i.path, i.sha256]));
  const files = Object.fromEntries(items.filter(i => !(i.path in pointers)).map(i => [i.path, { sha256: i.sha256, size: i.size }]));
  writeFileSync(join(o.out, 'plan.json'), JSON.stringify({ run: o.run, channel, version, keyId, published, live, retained, pointers, files,
    ...(o['site-builder'] && { site: { remove } }) }, null, 1) + '\n');
  process.stdout.write(`staged ${items.length} file(s) for ${channel} ${version} (run ${o.run}, key ${keyId})\n`);
}

// ------------------------------------------------------------------ site (home page only)
// siteBuilderArgv(BUILD_MJS, PEM, MIRROR, CHANNEL, TEMP, OWN): build.mjs's arguments, its output TEMP/site. Each page
// channel's mac, android and installer envelope is OWN(channel, series) (this upload's) or the mirror's live pointer; envelopes are
// copied into TEMP; the primary is the first of SITE_PRIMARY_ORDER with a mac envelope. A test-channel run builds a page
// of the test channel only (its throwaway key verifies nothing else).
export function siteBuilderArgv(builder, pem, mirror, channel, temp, own) {
  const channels = channel === 'test' ? ['test'] : SITE_CHANNELS;
  const argv = [builder, '--public-key', pem, '--out', join(temp, 'site')];
  const withMac = [];
  for (const ch of channels) {
    // A channel without a mac envelope has no section to show its APK or its Linux host command in.
    for (const series of ['mac', 'android', 'installer']) {
      const path = join(mirror, 'dl', 'channels', ch, series, 'manifest.json');
      const bytes = own(ch, series) ?? (existsSync(path) ? readFileSync(path) : null);
      if (!bytes) {
        if (series === 'mac') break;
        continue;
      }
      if (series === 'mac') withMac.push(ch);
      const file = join(temp, `${ch}-${series}.json`);
      writeFileSync(file, bytes);
      argv.push(`--${series}-envelope`, `${ch}=${file}`);
    }
  }
  const primary = channel === 'test' ? 'test' : SITE_PRIMARY_ORDER.find(ch => withMac.includes(ch)) ?? SITE_PRIMARY_ORDER[0];
  argv.push('--primary', primary);
  return argv;
}

async function site(args) {
  const o = options(args, ['mirror', 'channel', 'out', 'run', 'site-builder', 'public-key']);
  for (const name of ['mirror', 'channel', 'out', 'run', 'site-builder', 'public-key']) if (!o[name]) fail(`--${name} is required`);
  if (!/^[0-9]{8}T[0-9]{6}Z-[a-z0-9][a-z0-9-]{0,47}$/.test(o.run)) fail(`invalid run name ${o.run}`);
  if (!CHANNELS.includes(o.channel)) fail(`channel ${o.channel} not allowed`);
  if (existsSync(o.out)) fail(`${o.out} already exists: a stage is never rebuilt in place`);
  const c = join(o.mirror, 'dl', 'channels', o.channel);
  const { indexVersion: version } = channelState(o.mirror, o.channel);
  if (!version) fail(`${c}/index.json missing: a site-only run publishes the page of a live channel`);
  const temp = mkdtempSync(join(tmpdir(), 'stage-site-only-'));
  const built = {};
  try {
    const argv = siteBuilderArgv(o['site-builder'], o['public-key'], o.mirror, o.channel, temp, () => undefined);
    execFileSync(process.execPath, argv, { stdio: ['ignore', 'ignore', 'inherit'] });
    for (const full of listFiles(join(temp, 'site'))) {
      const path = relative(join(temp, 'site'), full);
      if (path === 'SHA256SUMS') continue;
      if (!sitePattern.test(path) || lstatSync(full).isSymbolicLink()) fail(`site builder wrote ${path}`);
      built[path] = readFileSync(full);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  if (!Object.keys(built).length) fail('site builder wrote nothing');
  const liveDir = join(o.mirror, 'site');
  const live = Object.fromEntries(listFiles(liveDir).map(full => [relative(liveDir, full), full]));
  const managed = managedSite(o.mirror);
  const gone = Object.keys(live).filter(p => !(p in built)).sort();
  const report = { changed: [], added: [], unchanged: [], remove: gone.filter(p => p in managed), liveOnly: gone.filter(p => !(p in managed)) };
  for (const path of Object.keys(built).sort()) {
    if (!(path in live)) report.added.push(path);
    else if (sha256File(live[path]) !== sha256(built[path])) report.changed.push(path);
    else report.unchanged.push(path);
  }
  const send = [...report.changed, ...report.added].sort();
  const items = send.map(path => ({ path: `site/${path}`, sha256: sha256(built[path]), size: built[path].length }));
  const noop = !items.length && !report.remove.length;
  mkdirSync(o.out, { recursive: true });
  if (!noop) {
    mkdirSync(join(o.out, 'upload'), { recursive: true });
    for (const path of send) {
      const dest = join(o.out, 'upload', 'files', 'site', path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, built[path], { flag: 'wx', mode: 0o644 });
    }
    writeFileSync(join(o.out, 'upload', 'PROMOTE.json'), JSON.stringify({ schema: 1, run: o.run, channel: o.channel, version, items,
      ...(report.remove.length && { remove: report.remove.map(path => `site/${path}`) }) }, null, 1) + '\n');
  }
  const pointers = Object.fromEntries(items.map(i => [i.path, i.sha256]));
  writeFileSync(join(o.out, 'plan.json'), JSON.stringify({ run: o.run, channel: o.channel, version, siteOnly: true, noop, pointers, files: {}, site: report }, null, 1) + '\n');
  process.stdout.write(!noop
    ? `staged ${items.length} site file(s) and ${report.remove.length} removal(s) for ${o.channel} (run ${o.run}, live index ${version}; ${report.unchanged.length} unchanged)\n`
    : `site unchanged: ${report.unchanged.length} file(s) identical to the live site (${o.channel}, live index ${version})\n`);
}

// ------------------------------------------------------------------ verify-tree
async function verifyTree(args) {
  const o = options(args, ['root', 'channel', 'envelope', 'public-key']);
  for (const name of ['root', 'channel', 'envelope', 'public-key']) if (!o[name]) fail(`--${name} is required`);
  const { verifyEnvelope, keyIdFor } = await import(pathToFileURL(o.envelope).href);
  const pub = readFileSync(o['public-key']);
  const base = join(o.root, 'dl', 'channels', o.channel);
  let count = 0;
  for (const full of listFiles(base)) {
    const rel = relative(o.root, full);
    if (lstatSync(full).isSymbolicLink()) fail(`${rel} is a symlink`);
    const m = /\/((manifest(?:-(.+))?|index)\.json)$/.exec(rel);
    if (!m || rel.includes('/blobs/')) continue;
    const s = relative(base, dirname(full));
    const native = Object.hasOwn(NATIVE_PLATFORMS, s);
    const { payload } = verifyEnvelope(readFileSync(full), pub, { channel: o.channel, ...(m[3] ? { version: m[3] } : {}),
      ...(native ? { keyId: keyIdFor(pub, 'dev') } : {}) });
    if (payload.kind === 'native-host' && !native) fail(`${rel}: not a supported native-host series`);
    count++;
    if (m[2] === 'index') {
      if (payload.kind !== 'channel-index' || s !== '') fail(`${rel}: not a channel index`);
    } else if (SERIES[s]) {
      if (payload.kind !== SERIES[s]) fail(`${rel}: kind ${payload.kind} in ${s}`);
      if (m[2] === 'manifest' && !readFileSync(full).equals(readFileSync(join(dirname(full), `manifest-${payload.version}.json`)))) {
        fail(`${rel}: not byte-identical to manifest-${payload.version}.json`);
      }
      for (const [ref, [sha, size]] of Object.entries(refsOf(o.channel, s, payload))) {
        const path = join(o.root, ref);
        if (native) verifyNativeArtifact(path, payload);
        else if (!existsSync(path) || statSync(path).size !== size || sha256File(path) !== sha) fail(`${rel}: ${ref} missing or wrong bytes`);
      }
    }
  }
  process.stdout.write(`verified ${count} envelope(s) under ${relative(o.root, base)}\n`);
}

async function main([command, ...args]) {
  if (command === 'build') return build(args);
  if (command === 'site') return site(args);
  if (command === 'retain') {
    const o = options(args, ['root', 'channel']);
    if (!o.root || !o.channel) fail('retain --root ROOT --channel CH');
    process.stdout.write(JSON.stringify(retainFromRoot(o.root, o.channel), null, 1) + '\n');
    return;
  }
  if (command === 'verify-tree') return verifyTree(args);
  fail('usage: stage.mjs build|site|retain|verify-tree … (see the header)');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { await main(process.argv.slice(2)); } catch (error) { console.error(`stage.mjs: ${error.message}`); process.exitCode = 1; }
}
