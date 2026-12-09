import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { verifyEnvelope } from '../../../apps/workstation/channel/envelope.mjs';
import { compareReleaseVersions } from '../../../packages/shared/src/release-order.mjs';
import { loadContract } from './dev-target-contract.mjs';

const fail = message => { throw new Error(message); };
const hash = b => createHash('sha256').update(b).digest('hex');
const json = p => JSON.parse(readFileSync(p, 'utf8'));
const save = (p, v) => writeFileSync(p, JSON.stringify(v) + '\n', { flag: 'wx', mode: 0o600 });
function directory(p) {
  if (!p?.startsWith('/') || realpathSync(p) !== p || !lstatSync(p).isDirectory()) fail('canonical absolute directory required');
  return p;
}
function inventory(root) {
  directory(root);
  const files = {};
  function walk(sub = '') {
    for (const ent of readdirSync(join(root, sub), { withFileTypes:true }).sort((a,b) => a.name.localeCompare(b.name))) {
      const rel = sub ? `${sub}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(rel);
      else if (ent.isFile()) files[rel] = hash(readFileSync(join(root, rel)));
      else fail('symlinks and special files are not accepted in channel input');
    }
  }
  walk();
  return files;
}
function publicTree(root) {
  chmodSync(root, 0o755);
  for (const e of readdirSync(root, {withFileTypes:true})) {
    const path = join(root,e.name);
    if(e.isDirectory()) publicTree(path); else if(e.isFile()) chmodSync(path,0o644); else fail('invalid public tree');
  }
}
const digest = files => hash(Buffer.from(JSON.stringify(Object.entries(files).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0))));
function verify(root, c) {
  const files = inventory(root), expected = { keyId:c.keyId, channel:'dev' };
  const envelope = (rel, kind, version) => verifyEnvelope(readFileSync(join(root,rel)), c.publicKeyPem,
    { ...expected, kind, ...(version && {version}) }).payload;
  const index = envelope('index.json', 'channel-index', c.version);
  if (index.schema !== 2 || JSON.stringify(Object.keys(index.live ?? {}).sort()) !== JSON.stringify(['bundle/amd64','bundle/arm64']) ||
      Object.values(index.live).some(v => v !== c.version)) fail('index must select both candidate Bundles');
  for (const [rel, sha] of Object.entries(files)) {
    if (rel === 'index.json') continue;
    if (/^blobs\/sha256\/[a-f0-9]{64}$/.test(rel)) {
      if (basename(rel) !== sha) fail('blob hash mismatch');
      continue;
    }
    const match = /^bundle\/(amd64|arm64)\/manifest(?:-(.+))?\.json$/.exec(rel);
    if (!match) fail('only Bundle channel files may be published');
    const p = envelope(rel, 'bundle', match[2] ?? c.version);
    if (p.schema !== 2 || p.platform !== `linux/${match[1]}` || p.components?.map(x => x.name).join() !== 'pf,station,web,workflows') fail('invalid Bundle shape');
    for (const part of p.components) {
      if (!/^[a-f0-9]{64}$/.test(part.sha256) || !/^[a-f0-9]{64}$/.test(part.tree) ||
          files[`blobs/sha256/${part.sha256}`] !== part.sha256 || readFileSync(join(root, 'blobs/sha256',part.sha256)).length !== part.size) fail('invalid Bundle component');
    }
    if (!match[2] && (p.published !== index.published || files[`bundle/${match[1]}/manifest-${c.version}.json`] !== sha)) fail('candidate pointer mismatch');
  }
  for (const arch of ['amd64','arm64']) if (!files[`bundle/${arch}/manifest.json`]) fail('missing Bundle pointer');
  return files;
}
function main([verb, target, file, input, ...extra]) {
  if (extra.length) fail('unexpected arguments');
  if (verb === 'snapshot') {
    if (file || input) fail('snapshot accepts only a legacy directory');
    console.log(digest(inventory(target))); return;
  }
  const c = loadContract(file);
  if (!target?.startsWith('/') || join(directory(dirname(target)),basename(target)) !== target || target === '/') fail('canonical target required');
  const binding = { publicKeyPem:c.publicKeyPem, keyId:c.keyId, handover:c.handover };
  if (verb === 'init') {
    if (existsSync(target)) fail('target already exists');
    directory(input);
    if (target.startsWith(`${input}/`) || input.startsWith(`${target}/`)) fail('target and legacy root must be disjoint');
    if (digest(inventory(input)) !== c.handover.legacySha256) fail('legacy inventory changed since handover confirmation');
    mkdirSync(target, {mode:0o755});
    try {
      mkdirSync(join(target,'generations')); mkdirSync(join(target,'state'),{mode:0o700});
      cpSync(input,join(target,'legacy'),{recursive:true});
      if (digest(inventory(join(target,'legacy'))) !== c.handover.legacySha256) fail('legacy copy mismatch');
      publicTree(join(target,'legacy'));
      save(join(target,'binding.json'),{...binding, legacySource:input});
      symlinkSync('legacy',join(target,'current'));
    } catch (error) { rmSync(target,{recursive:true,force:true}); throw error; }
    console.log('handover initialized: legacy bytes preserved, no development activation'); return;
  }
  directory(target);
  const {legacySource, ...bound} = json(join(target,'binding.json'));
  if (JSON.stringify(bound) !== JSON.stringify(binding)) fail('contract differs from initialized handover or pin');
  if (digest(inventory(legacySource)) !== c.handover.legacySha256) fail('original legacy entry changed after handover');
  if (digest(inventory(join(target,'legacy'))) !== c.handover.legacySha256) fail('legacy rollback bytes changed');
  const link = join(target,'current');
  const active = readlinkSync(link);
  if (active !== 'legacy' && !/^generations\/gen-[A-Za-z0-9]+\/files$/.test(active)) fail('unmanaged active pointer');
  const activeRoot = directory(join(target,active));
  const meta = active === 'legacy' ? null : json(join(dirname(activeRoot),'receipt.json'));
  const activate = next => {
    const tmp = mkdtempSync(join(target,'state','switch-'));
    try { symlinkSync(next,join(tmp,'link')); renameSync(join(tmp,'link'),link); }
    finally { rmSync(tmp,{recursive:true,force:true}); }
  };
  if (verb === 'rollback') {
    if (input || meta?.version !== c.version) fail('only the active candidate can be rolled back');
    if (meta.previous !== 'legacy' && !/^generations\/gen-[A-Za-z0-9]+\/files$/.test(meta.previous)) fail('invalid rollback pointer');
    const previous = directory(join(target,meta.previous));
    if (digest(inventory(previous)) !== meta.previousSha256) fail('rollback generation differs from recorded bytes');
    activate(meta.previous); console.log('restored previous pointer, immutable generations retained'); return;
  }
  if (verb === 'verify') {
    if (input || !meta || meta.version !== c.version || meta.commit !== c.commit) fail('candidate is not active');
    verify(activeRoot,c); console.log('active final /channels/dev files verified'); return;
  }
  if (verb !== 'publish' || !input) fail('expected init, publish, verify or rollback');
  directory(input);
  if (input === target || input.startsWith(`${target}/`) || target.startsWith(`${input}/`)) fail('upload source and target must be disjoint');
  const sourceFiles = verify(input,c);
  if (meta) {
    verify(activeRoot,{...c,version:meta.version});
    if (meta.version === c.version) {
      if (meta.commit !== c.commit || digest(sourceFiles) !== digest(inventory(activeRoot))) fail('same version has different bytes or commit');
      console.log('candidate already active'); return;
    }
    if (compareReleaseVersions(c.version,meta.version) <= 0) fail('candidate must be newer');
    for (const [rel,sha] of Object.entries(inventory(activeRoot))) {
      if (rel === 'index.json' || /^bundle\/(amd64|arm64)\/manifest\.json$/.test(rel)) continue;
      if (sourceFiles[rel] !== sha) fail('new generation must retain published immutable bytes');
    }
  }
  const gen = mkdtempSync(join(target,'generations','gen-')), dest = join(gen,'files');
  const next = `generations/${basename(gen)}/files`;
  try {
    cpSync(input,dest,{recursive:true});
    if (digest(verify(dest,c)) !== digest(sourceFiles)) fail('transfer changed candidate bytes');
    publicTree(dest);
    chmodSync(gen, 0o755);
    save(join(gen,'receipt.json'), {version:c.version, commit:c.commit, approvalRef:c.approvalRef,
      previous:active, previousSha256:digest(inventory(activeRoot))});
    activate(next);
    console.log(`activated ${c.version} at /channels/dev; receipt ${basename(gen)}`);
  } finally { if (readlinkSync(link) !== next) rmSync(gen,{recursive:true,force:true}); }
}
try { main(process.argv.slice(2)); }
catch (error) { console.error(`dev-target: ${error.message}`); process.exitCode = 1; }
