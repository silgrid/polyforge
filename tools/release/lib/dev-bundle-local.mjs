import { createHash, createPrivateKey } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { constants, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEnvelope, keyIdFor, verifyEnvelope } from '../../../apps/workstation/channel/envelope.mjs';
import { parseReleasePayloadVersion } from '../../../packages/shared/src/release-order.mjs';

const kit = fileURLToPath(new URL('..', import.meta.url));
const envelope = fileURLToPath(new URL('../../../apps/workstation/channel/envelope.mjs', import.meta.url));
const channel = 'dev', keyName = 'devbundle';
const channelPath = 'dl/channels/dev', generationRoot = 'root';
const arches = ['amd64', 'arm64'];
const names = 'pf,station,web,workflows';
const pointers = ['index.json', ...arches.map(a => `bundle/${a}/manifest.json`)];
const fail = message => { throw new Error(message); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx' });
const copyTree = (src, dest) => cpSync(src, dest, { recursive: true, mode: constants.COPYFILE_FICLONE });
function entry(path) {
  try { return lstatSync(path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function regular(path) {
  if (!entry(path)?.isFile()) fail(`expected a regular file: ${path}`);
  return path;
}
function dir(path) {
  if (!entry(path)?.isDirectory() || realpathSync(path) !== path) fail(`expected a canonical directory: ${path}`);
  return path;
}
function development(version) {
  const parsed = parseReleasePayloadVersion(version);
  return parsed?.kind === 'development' && parsed.anchor.startsWith('0.3.0-rc.');
}

function command(bin, args, input, root) {
  const result = spawnSync(bin, args, { input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...(root && { PF_CHANNEL_ROOT: root }) } });
  if (result.status !== 0) fail(result.error?.message ?? (result.stderr.trim() || `${bin} failed (${result.status ?? result.signal})`));
  return result.stdout;
}
function pfc(root, args, input) {
  return command('python3', ['-I', join(kit, 'vm/files/pf-channel'), ...args], input, root);
}
function stageTool(args, input) {
  return command(process.execPath, [join(kit, 'vm/lib/stage.mjs'), ...args], input);
}

async function stdinKey() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 8192) fail('expected an Ed25519 private key on stdin');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function keyPin(pub, pin, publicKeyId) {
  if (keyIdFor(pub, keyName) !== pin) fail('development key pin does not match');
  if (keyIdFor(pub, 'dev') === publicKeyId) fail('the legacy public signing key is not a development key');
}

async function main([publicKeyId, verb, workspace, arg, tail, ...extra]) {
  if (!workspace?.startsWith('/') || extra.length) fail('expected an absolute local workspace and exact arguments');
  const parent = dirname(workspace);
  dir(parent);
  if (join(parent, basename(workspace)) !== workspace || workspace === '/') fail('expected a canonical workspace path');
  const pinFile = join(workspace, 'work.json'), publicFile = join(workspace, 'development.pem');
  const stages = join(workspace, 'stages'), generations = join(workspace, 'generations');
  const download = join(workspace, 'download'), live = join(download, 'development');
  if (verb === 'init') {
    if (!arg || !tail) fail('init requires a public key file and development key pin');
    if (entry(workspace)) fail('workspace already exists; initialize a new independent directory');
    const pub = readFileSync(regular(arg), 'utf8');
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(pub)) fail('expected a public key PEM');
    keyPin(pub, tail, publicKeyId);
    mkdirSync(workspace, { mode: 0o700 });
    for (const d of [stages, generations, download]) mkdirSync(d);
    writeFileSync(publicFile, pub, { flag: 'wx' });
    writeJson(pinFile, { kind: 'dev-bundle-local', keyId: tail });
    console.log('initialized independent development Bundle workspace');
    return;
  }
  const version = arg;
  if (!development(version)) fail('expected a 0.3.0-rc.N.dev.M candidate');
  dir(workspace);
  for (const d of [stages, generations, download]) dir(d);
  if (readdirSync(download).some(name => name !== 'development')) {
    fail('download target is not dedicated to development Bundles');
  }
  const { kind, keyId } = json(regular(pinFile)), pub = readFileSync(regular(publicFile));
  if (kind !== 'dev-bundle-local') fail('not an independent development workspace');
  keyPin(pub, keyId, publicKeyId);
  const key = { keyId, channel };
  const dest = join(stages, version);
  const rootOf = id => dir(join(generations, id, generationRoot));
  const targetOf = id => join('..', 'generations', id, generationRoot, channelPath);
  const metadata = id => json(regular(join(generations, id, 'release.json')));
  function liveId() {
    const st = entry(live);
    if (!st) return null;
    if (!st.isSymbolicLink()) fail('development download pointer is not managed by this workspace');
    const id = /^\.\.\/generations\/(gen-[A-Za-z0-9]+)\/root\/dl\/channels\/dev$/.exec(readlinkSync(live))?.[1];
    if (!id) fail('development download pointer is outside this workspace');
    return id;
  }
  function previousRoot(id) {
    const root = rootOf(id);
    dir(join(root, channelPath));
    return root;
  }
  function readEnvelope(root, rel, expected) {
    const path = join(root, channelPath, rel);
    dir(dirname(path));
    return verifyEnvelope(readFileSync(regular(path)), pub, { ...key, ...expected }).payload;
  }
  function verifyLive(root, v) {
    const base = dir(join(root, channelPath));
    const idx = readEnvelope(root, 'index.json', { version: v, kind: 'channel-index' });
    if (idx.schema !== 2 || !idx.live || Object.keys(idx.live).length !== arches.length || arches.some(a => idx.live[`bundle/${a}`] !== v)) {
      fail('index does not select both development Bundles');
    }
    for (const arch of arches) {
      const manifest = readEnvelope(root, `bundle/${arch}/manifest.json`, { version: v, kind: 'bundle' });
      if (manifest.platform !== `linux/${arch}` || manifest.published !== idx.published) fail(`wrong development payload for ${arch}`);
    }
    // The channel tree can be served as files; work records and historical generations stay outside it.
    const layout = { '.': /^(?:blobs|bundle|index\.json)$/, blobs: /^sha256$/, 'blobs/sha256': /^[a-f0-9]{64}$/,
      bundle: /^(?:amd64|arm64)$/, ...Object.fromEntries(arches.map(a => [`bundle/${a}`, /^manifest(?:-[0-9a-z.-]+)?\.json$/])) };
    function walk(sub = '.') {
      for (const d of readdirSync(join(base, sub), { withFileTypes: true })) {
        const child = join(sub, d.name);
        if (!layout[sub]?.test(d.name) || (Object.hasOwn(layout, child) ? !d.isDirectory() : !d.isFile())) fail(`unexpected development target entry: ${child}`);
        if (d.isDirectory()) walk(child);
      }
    }
    walk();
    stageTool(['verify-tree', '--root', root, '--channel', channel, '--envelope', envelope, '--public-key', publicFile]);
  }
  function pointerHashes(root) {
    return Object.fromEntries(pointers.filter(rel => entry(join(root, channelPath, rel)))
      .map(rel => [`${channelPath}/${rel}`, { sha256: sha(readFileSync(join(root, channelPath, rel))) }]));
  }
  function activate(id) {
    // Only the link is visible to the local file distributor; promotion never mutates a visible generation.
    const temp = mkdtempSync(join(generations, '.switch-'));
    try {
      const link = join(temp, 'link');
      symlinkSync(targetOf(id), link);
      renameSync(link, live);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  }
  const active = liveId();
  const base = active ? metadata(active) : null;
  const activeRoot = active ? previousRoot(active) : undefined;
  if (active) verifyLive(activeRoot, base.version);

  if (verb === 'stage') {
    if (!tail || entry(dest)) fail('stage requires a packer output and a version not already staged');
    const input = dir(tail);
    const temp = mkdtempSync(join(stages, '.stage-'));
    try {
      const pem = await stdinKey();
      let privateKey;
      try { privateKey = createPrivateKey(pem); } catch { fail('expected an Ed25519 private key on stdin'); }
      const items = [];
      let published;
      for (const arch of arches) {
        const bundle = dir(join(input, arch));
        const components = dir(join(bundle, 'components'));
        const raw = readFileSync(regular(join(bundle, `payload-${version}.json`)));
        const payload = JSON.parse(raw);
        if (payload.schema !== 2 || payload.platform !== `linux/${arch}` || payload.stage0 < 1 ||
            !Number.isSafeInteger(payload.stage0) || payload.security !== false || !Number.isSafeInteger(payload.requires?.base) ||
            payload.requires.base < 1 || payload.origins !== undefined || payload.components?.map(c => c.name).join() !== names ||
            payload.components.some(c => !/^[a-f0-9]{64}$/.test(c.tree) || !/^[a-f0-9]{64}$/.test(c.sha256) ||
              !Number.isSafeInteger(c.expanded) || c.expanded < 1 ||
              !Number.isSafeInteger(c.size) || c.size < 1)) fail(`invalid development Bundle payload for ${arch}`);
        for (const c of payload.components) regular(join(components, `${c.name}.zip`));
        published ??= payload.published;
        const signed = createEnvelope(raw, privateKey, keyName);
        verifyEnvelope(signed, pub, { ...key, version, kind: 'bundle' });
        const path = join(temp, `${arch}.json`);
        writeFileSync(path, signed, { flag: 'wx' });
        items.push({ kind: 'bundle-envelope', arch, envelope: path, components });
      }
      const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
      const run = `${stamp}-devbundle-${basename(temp).slice(-6).toLowerCase()}`;
      const spec = join(temp, 'items.json'), staged = join(temp, 'stage'), empty = join(temp, 'empty');
      mkdirSync(empty);
      writeJson(spec, { channel, version, published, items });
      const message = stageTool(['build', '--input', spec, '--mirror', activeRoot ?? empty, '--out', staged, '--run', run,
        '--envelope', envelope, '--key-name', keyName, '--public-key', publicFile], pem);
      writeJson(join(staged, 'base.json'), { version: base?.version ?? null, pointers: activeRoot ? pointerHashes(activeRoot) : {} });
      renameSync(staged, dest);
      console.log(message.trim());
    } finally { rmSync(temp, { recursive: true, force: true }); }
    return;
  }
  if (tail) fail('unexpected argument');
  if (verb === 'rollback') {
    if (base?.version !== version) fail('not the active development version');
    const previous = base.previous;
    if (previous !== null && !/^gen-[A-Za-z0-9]+$/.test(previous)) fail('invalid rollback generation');
    const priorRoot = previous ? previousRoot(previous) : undefined;
    const prior = previous ? metadata(previous) : null;
    if (prior) verifyLive(priorRoot, prior.version);
    const want = priorRoot ? pointerHashes(priorRoot) : {};
    const work = mkdtempSync(join(generations, 'gen-'));
    try {
      const root = join(work, generationRoot);
      copyTree(activeRoot, root);
      const snap = Buffer.from(JSON.stringify({ channels: { [channel]: { pointers: want } } }));
      pfc(root, ['revert', channel, '--snapshot', '-', '--confirm', sha(snap)], snap);
      if (JSON.stringify(pointerHashes(root)) !== JSON.stringify(want)) fail('restored pointers do not match the snapshot');
      if (prior) {
        // Retain immutable objects for readers that already fetched the newer manifest.
        verifyLive(root, prior.version);
        writeJson(join(work, 'release.json'), prior);
        activate(basename(work));
      } else {
        unlinkSync(live);
      }
    } finally { if (liveId() !== basename(work)) rmSync(work, { recursive: true, force: true }); }
    console.log(`restored development pointers before ${version}`);
    return;
  }
  if (verb !== 'promote' && verb !== 'resume') fail('unknown local development verb');
  if (base?.version === version) {
    console.log(`development Bundle ${version} already active and verified`);
    return;
  }
  dir(dest);
  const stagedBase = json(regular(join(dest, 'base.json')));
  const liveBase = { version: base?.version ?? null, pointers: activeRoot ? pointerHashes(activeRoot) : {} };
  if (JSON.stringify(stagedBase) !== JSON.stringify(liveBase)) fail('stage was built against a different development pointer set');
  const upload = dir(join(dest, 'upload'));
  const plan = json(regular(join(upload, 'PROMOTE.json')));
  const required = new Set(pointers.map(rel => `${channelPath}/${rel}`));
  for (const arch of arches) required.add(`${channelPath}/bundle/${arch}/manifest-${version}.json`);
  const paths = new Set(plan.items?.map(x => x.path));
  if (plan.channel !== channel || plan.version !== version || !/^\d{8}T\d{6}Z-devbundle-[a-z0-9]{6}$/.test(plan.run) ||
      plan.remove !== undefined || [...required].some(p => !paths.has(p)) ||
      [...paths].some(p => !required.has(p) && !/^dl\/channels\/dev\/blobs\/sha256\/[a-f0-9]{64}$/.test(p))) {
    fail('staged release must contain only the two development Bundles and their index');
  }
  const generation = mkdtempSync(join(generations, 'gen-'));
  const root = join(generation, generationRoot);
  try {
    if (activeRoot) copyTree(activeRoot, root); else mkdirSync(root);
    const incoming = join(root, 'incoming', plan.run);
    mkdirSync(dirname(incoming), { recursive: true });
    copyTree(upload, incoming);
    pfc(root, ['promote', plan.run, '--dry-run']);
    pfc(root, ['promote', plan.run, '--confirm', version]);
    verifyLive(root, version);
    pfc(root, ['drop-incoming', plan.run]);
    writeJson(join(generation, 'release.json'), { version, previous: active });
    activate(basename(generation));
    console.log(`promoted and verified development Bundle ${version} (amd64, arm64)`);
  } finally { if (liveId() !== basename(generation)) rmSync(generation, { recursive: true, force: true }); }
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(`dev-bundle-local: ${error.message}`); process.exitCode = 1; }
