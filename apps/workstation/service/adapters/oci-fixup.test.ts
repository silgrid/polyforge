// Unit tests of oci-fixup.mjs (polyforge#323): Kiri-shaped `docker save` archives (manifest.json + blobs/sha256/* only) completed
// into an OCI image layout. Fixtures are built here; no Docker, no network.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gzipSync, zstdCompressSync } from 'node:zlib';
import { containerdName, ociFixup } from './oci-fixup.mjs';

const TOOL = join(dirname(fileURLToPath(import.meta.url)), 'oci-fixup.mjs');
const T = { timeout: 30_000 };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// ---------------------------------------------------------------- fixtures
function header(name: string, size: number, type = '0', mtime = 1733450000): Buffer {
  const block = Buffer.alloc(512);
  block.write(name, 0, 100, 'utf8');
  block.write('0000644\0', 100, 8, 'latin1');
  block.write('0000000\0', 108, 8, 'latin1');
  block.write('0000000\0', 116, 8, 'latin1');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
  block.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'latin1');
  block.fill(0x20, 148, 156);
  block.write(type, 156, 1, 'latin1');
  block.write('ustar\0', 257, 6, 'latin1');
  block.write('00', 263, 2, 'latin1');
  let sum = 0;
  for (const b of block) sum += b;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return block;
}
const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`);
}
/** A tar of [name, bytes] (bytes null: a directory); `trailer` zero bytes at the end (Go writes 1024, GNU tar 10240-aligned). */
type Entry = [string, Buffer | null];
type TarOptions = { trailer?: number; paxPaths?: boolean };
function tar(entries: Entry[], { trailer = 1024, paxPaths = false }: TarOptions = {}): Buffer {
  const parts: Buffer[] = [];
  for (const [name, data] of entries) {
    if (data === null) { parts.push(header(name, 0, '5')); continue; }
    if (paxPaths) {
      const rec = paxRecord('path', name);
      parts.push(header('PaxHeaders/x', rec.length, 'x'), rec, pad(rec.length));
      parts.push(header('short', data.length));
    } else parts.push(header(name, data.length));
    parts.push(data, pad(data.length));
  }
  parts.push(Buffer.alloc(trailer));
  return Buffer.concat(parts);
}
/** Reads a ustar/pax tar (as this tool and the fixtures write it): name → bytes, in order, and the end-of-archive offset. */
function untar(buf: Buffer): { members: Map<string, Buffer>; end: number } {
  const out = new Map<string, Buffer>();
  let pax: Record<string, string> = {};
  let at = 0;
  for (; at + 512 <= buf.length; ) {
    const h = buf.subarray(at, at + 512);
    if (h.every(b => b === 0)) break;
    const field = (o: number, l: number) => h.subarray(o, o + l).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12), 8);
    const type = String.fromCharCode(h[156]);
    const data = buf.subarray(at + 512, at + 512 + size);
    at += 512 + size + pad(size).length;
    if (type === 'x') {
      for (const line of data.toString().split('\n').filter(Boolean)) { const [k = '', v = ''] = line.replace(/^\d+ /, '').split('='); pax[k] = v; }
      continue;
    }
    if (type === '0') out.set(pax.path ?? field(0, 100), Buffer.from(data));
    pax = {};
  }
  return { members: out, end: at };
}

const gzLayer = gzipSync(tar([['etc/hostname', Buffer.from('fixture\n')]]));
const plainLayer = tar([['bin/x', Buffer.from('#!/bin/sh\n')]]);
const zstdLayer = zstdCompressSync(tar([['usr/y', Buffer.from('y\n')]]));
function config(arch = 'amd64', extra: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({ architecture: arch, os: 'linux', ...extra, rootfs: { type: 'layers', diff_ids: [] }, config: {} }));
}
/** A Kiri-shaped docker save: manifest.json + blobs/sha256/* only. */
type SaveOptions = TarOptions & { cfg?: Buffer; layers?: Buffer[]; repoTags?: string[] | null; entries?: number; dirs?: boolean; noTags?: boolean };
function kiriSave({ cfg = config(), layers = [gzLayer, plainLayer], repoTags = ['busybox:1.36.1'], entries = 1, dirs = false, noTags = false,
  ...opts }: SaveOptions = {}): Buffer {
  const blobs: Entry[] = [cfg, ...layers].map(b => [`blobs/sha256/${sha(b)}`, b]);
  const image: Record<string, unknown> = { Config: `blobs/sha256/${sha(cfg)}`, RepoTags: repoTags, Layers: layers.map(l => `blobs/sha256/${sha(l)}`) };
  if (noTags) delete image.RepoTags;
  const manifest = Buffer.from(JSON.stringify(Array.from({ length: entries }, () => image)));
  const dirEntries: Entry[] = dirs ? [['blobs/', null], ['blobs/sha256/', null]] : [];
  return tar([...dirEntries, ...blobs, ['manifest.json', manifest]], opts);
}
async function fixup(input: Buffer) {
  const parts: Buffer[] = [];
  const result = await ociFixup(Readable.from([input]), async b => { parts.push(Buffer.from(b)); });
  return { result, out: Buffer.concat(parts) };
}
function cli(args: string[], input?: Buffer, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [TOOL, ...args], { input, env: { PATH: process.env.PATH ?? '', ...env }, maxBuffer: 256 * 1024 * 1024 });
}
type Descriptor = { mediaType: string; digest: string; size: number; platform: Record<string, string>; annotations?: Record<string, string> };
const member = (out: Buffer, name: string) => { const m = untar(out).members.get(name); assert.ok(m, name); return m; };
const index = (out: Buffer): { schemaVersion: number; mediaType: string; manifests: Descriptor[] } => JSON.parse(member(out, 'index.json').toString());

// ---------------------------------------------------------------- the three additions, bytes kept, reproducible
test('Kiri-shaped save: adds an OCI manifest blob, index.json and oci-layout', T, async () => {
  const cfg = config();
  const input = kiriSave({ cfg });
  const { result, out } = await fixup(input);
  const { members } = untar(out);
  assert.equal(result.passthrough, false);
  assert.deepEqual(JSON.parse(member(out, 'oci-layout').toString()), { imageLayoutVersion: '1.0.0' });
  const idx = index(out);
  assert.equal(idx.schemaVersion, 2);
  assert.equal(idx.mediaType, 'application/vnd.oci.image.index.v1+json');
  assert.equal(idx.manifests.length, 1);
  const d = idx.manifests[0]!;
  assert.deepEqual(d.platform, { architecture: 'amd64', os: 'linux' });
  assert.deepEqual(d.annotations, { 'io.containerd.image.name': 'docker.io/library/busybox:1.36.1', 'org.opencontainers.image.ref.name': '1.36.1' });
  const mbytes = member(out, `blobs/sha256/${d.digest.slice(7)}`);
  assert.equal(sha(mbytes), d.digest.slice(7));
  assert.equal(mbytes.length, d.size);
  const m = JSON.parse(mbytes.toString());
  assert.equal(m.mediaType, 'application/vnd.oci.image.manifest.v1+json');
  assert.deepEqual(m.config, { mediaType: 'application/vnd.oci.image.config.v1+json', digest: `sha256:${sha(cfg)}`, size: cfg.length });
  assert.deepEqual(m.layers, [
    { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: `sha256:${sha(gzLayer)}`, size: gzLayer.length },
    { mediaType: 'application/vnd.oci.image.layer.v1.tar', digest: `sha256:${sha(plainLayer)}`, size: plainLayer.length },
  ]);
  assert.deepEqual(result.manifests, [{ digest: d.digest, platform: 'linux/amd64', name: 'docker.io/library/busybox:1.36.1' }]);
  assert.equal(members.size, untar(input).members.size + 3);
});

test('every input member stays byte for byte (the input up to its end-of-archive blocks is the output prefix)', T, async () => {
  for (const opts of [{}, { dirs: true }, { paxPaths: true }, { trailer: 10240 }] as SaveOptions[]) {
    const input = kiriSave(opts);
    const { out } = await fixup(input);
    const { end } = untar(input);
    assert.ok(out.subarray(0, end).equals(input.subarray(0, end)), JSON.stringify(opts));
    for (const [name, bytes] of untar(input).members) assert.ok(member(out, name).equals(bytes), name);
    assert.ok(out.subarray(-1024).every(b => b === 0));
  }
});

test('the output is reproducible: two runs, the function, file→file and stdin→stdout give the same bytes', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const input = kiriSave({ dirs: true });
    const a = (await fixup(input)).out;
    const b = (await fixup(input)).out;
    assert.ok(a.equals(b));
    writeFileSync(join(dir, 'in.tar'), input);
    const file = cli([join(dir, 'in.tar'), join(dir, 'out.tar')]);
    assert.equal(file.status, 0, file.stderr.toString());
    assert.ok(readFileSync(join(dir, 'out.tar')).equals(a));
    assert.equal(JSON.parse(file.stderr.toString()).passthrough, false);
    const quiet = cli(['--quiet', '-', '-'], input);
    assert.equal(quiet.stderr.toString(), '');
    assert.ok(quiet.stdout.equals(a));
    const pipe = cli([], input);
    assert.equal(pipe.status, 0, pipe.stderr.toString());
    assert.ok(pipe.stdout.equals(a));
    const dash = cli(['-', '-'], input);
    assert.ok(dash.stdout.equals(a));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a large archive written to a file and to a pipe: no warning on stderr (backpressure waits leave no listeners behind)', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const big = Buffer.alloc(24 * 1024 * 1024);
    for (let i = 0; i < big.length; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i);
    const input = kiriSave({ layers: [gzipSync(big, { level: 1 })] });
    writeFileSync(join(dir, 'in.tar'), input);
    const file = cli(['--quiet', join(dir, 'in.tar'), join(dir, 'out.tar')]);
    assert.equal(file.status, 0);
    assert.equal(file.stderr.toString(), '');
    const pipe = cli(['--quiet', join(dir, 'in.tar')]);
    assert.equal(pipe.status, 0);
    assert.equal(pipe.stderr.toString(), '');
    assert.ok(pipe.stdout.equals(readFileSync(join(dir, 'out.tar'))));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GNU tar can list the output, and a system-tar (pax) Kiri-shaped archive with directories is completed', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const cfg = config();
    mkdirSync(join(dir, 'src', 'blobs', 'sha256'), { recursive: true });
    for (const b of [cfg, gzLayer]) writeFileSync(join(dir, 'src', 'blobs', 'sha256', sha(b)), b);
    writeFileSync(join(dir, 'src', 'manifest.json'), JSON.stringify([{ Config: `blobs/sha256/${sha(cfg)}`, RepoTags: ['a:1'], Layers: [`blobs/sha256/${sha(gzLayer)}`] }]));
    const made = spawnSync('tar', ['--format=pax', '-C', join(dir, 'src'), '-cf', join(dir, 'in.tar'), 'blobs', 'manifest.json']);
    assert.equal(made.status, 0, made.stderr.toString());
    const run = cli([join(dir, 'in.tar'), join(dir, 'out.tar')]);
    assert.equal(run.status, 0, run.stderr.toString());
    const listed = spawnSync('tar', ['-tf', join(dir, 'out.tar')], { encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    const names = listed.stdout.trim().split('\n');
    for (const n of ['blobs/', 'manifest.json', 'index.json', 'oci-layout', `blobs/sha256/${sha(cfg)}`]) assert.ok(names.includes(n), n);
    const idx = JSON.parse(spawnSync('tar', ['-xOf', join(dir, 'out.tar'), 'index.json']).stdout.toString());
    assert.equal(idx.manifests.length, 1);
    assert.equal(idx.manifests[0].annotations['io.containerd.image.name'], 'docker.io/library/a:1');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- refusals
test('a blob whose content digest differs from its name is refused; no output file is left', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const cfg = config();
    const name = `blobs/sha256/${sha(gzLayer)}`;
    const forged = Buffer.from(gzLayer);
    forged[forged.length - 1] ^= 1;
    const input = tar([[`blobs/sha256/${sha(cfg)}`, cfg], [name, forged],
      ['manifest.json', Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${sha(cfg)}`, RepoTags: [], Layers: [name] }]))]]);
    await assert.rejects(fixup(input), new RegExp(`${name}: content digest sha256:${sha(forged)} does not match its name`));
    writeFileSync(join(dir, 'in.tar'), input);
    const run = cli([join(dir, 'in.tar'), join(dir, 'out.tar')]);
    assert.equal(run.status, 1);
    assert.match(run.stderr.toString(), /does not match its name/);
    assert.equal(existsSync(join(dir, 'out.tar')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refusals: existing output kept, oci-layout without index.json, not the blobs layout, truncated, config without os', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    writeFileSync(join(dir, 'in.tar'), kiriSave());
    writeFileSync(join(dir, 'out.tar'), 'mine');
    const exists = cli([join(dir, 'in.tar'), join(dir, 'out.tar')]);
    assert.equal(exists.status, 1);
    assert.equal(readFileSync(join(dir, 'out.tar'), 'utf8'), 'mine');
    assert.equal(cli(['--force']).status, 2);
    assert.equal(cli(['a', 'b', 'c']).status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const cfg = config();
  const blobs: Entry[] = [[`blobs/sha256/${sha(cfg)}`, cfg]];
  const m = Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${sha(cfg)}`, Layers: [] }]));
  await assert.rejects(fixup(tar([...blobs, ['manifest.json', m], ['oci-layout', Buffer.from('{}')]])), /oci-layout but no index\.json/);
  const classic = Buffer.from(JSON.stringify([{ Config: 'abc.json', Layers: ['abc/layer.tar'] }]));
  await assert.rejects(fixup(tar([['abc.json', cfg], ['manifest.json', classic]])), /not a blobs\/sha256\/<hex> member/);
  const whole = kiriSave();
  await assert.rejects(fixup(whole.subarray(0, untar(whole).end)), /ended before its end-of-archive/);
  await assert.rejects(fixup(whole.subarray(0, 700)), /ended before its end-of-archive/);
  const noOs = Buffer.from(JSON.stringify({ architecture: 'amd64' }));
  await assert.rejects(fixup(kiriSave({ cfg: noOs })), /names no os and architecture/);
  await assert.rejects(fixup(tar([...blobs])), /manifest\.json is missing/);
  const badSum = Buffer.from(whole);
  badSum[0] ^= 1;
  await assert.rejects(fixup(badSum), /checksum mismatch/);
});

// ---------------------------------------------------------------- pass-through and the index shapes
test('an archive that already has index.json passes through unchanged', T, async () => {
  const done = (await fixup(kiriSave())).out;
  const docker25 = Buffer.concat([done, Buffer.alloc(8192)]);   // and whatever record padding its writer added
  const { result, out } = await fixup(docker25);
  assert.equal(result.passthrough, true);
  assert.ok(out.equals(docker25));
  assert.equal(result.manifests?.length, 1);
  const run = cli([], docker25);
  assert.equal(run.status, 0);
  assert.ok(run.stdout.equals(docker25));
});

test('no tag: RepoTags empty or absent → one index entry without name annotations', T, async () => {
  for (const opts of [{ repoTags: [] }, { noTags: true }, { repoTags: null }] as SaveOptions[]) {
    const { result, out } = await fixup(kiriSave(opts));
    const idx = index(out);
    assert.equal(idx.manifests.length, 1);
    assert.equal(idx.manifests[0]!.annotations, undefined);
    assert.equal(result.manifests?.[0]?.name, null);
  }
});

test('several tags → one index entry, named by the first tag', T, async () => {
  const idx = index((await fixup(kiriSave({ repoTags: ['img:1', 'img:latest', 'other/img:2'] }))).out);
  assert.equal(idx.manifests.length, 1);
  assert.deepEqual(idx.manifests[0]!.annotations, { 'io.containerd.image.name': 'docker.io/library/img:1', 'org.opencontainers.image.ref.name': '1' });
});

test('a digest reference in RepoTags is not a tag: no annotation from it (Kiri records caddy@sha256:…)', T, async () => {
  const ref = `caddy@sha256:${'4c'.repeat(32)}`;
  assert.equal(index((await fixup(kiriSave({ repoTags: [ref] }))).out).manifests[0]!.annotations, undefined);
  const mixed = index((await fixup(kiriSave({ repoTags: [ref, `caddy:2.10.2-alpine@sha256:${'4c'.repeat(32)}`, 'caddy:2'] }))).out);
  assert.equal(mixed.manifests.length, 1);
  assert.deepEqual(mixed.manifests[0]!.annotations, { 'io.containerd.image.name': 'docker.io/library/caddy:2', 'org.opencontainers.image.ref.name': '2' });
});

test('ref.name: a registry port is not a tag (latest); the tag after the last path segment\'s colon', T, async () => {
  const name = async (tag: string) => index((await fixup(kiriSave({ repoTags: [tag] }))).out).manifests[0]!.annotations?.['org.opencontainers.image.ref.name'];
  assert.equal(await name('localhost:5000/a/b'), 'latest');
  assert.equal(await name('localhost:5000/a/b:7'), '7');
});

test('arm64 with variant v8 → platform linux/arm64/v8', T, async () => {
  const { result, out } = await fixup(kiriSave({ cfg: config('arm64', { variant: 'v8' }) }));
  assert.deepEqual(index(out).manifests[0]!.platform, { architecture: 'arm64', os: 'linux', variant: 'v8' });
  assert.equal(result.manifests?.[0]?.platform, 'linux/arm64/v8');
});

test('zstd layers get the zstd media type; the same image listed twice gives one index entry', T, async () => {
  const { out } = await fixup(kiriSave({ layers: [zstdLayer], entries: 2 }));
  const idx = index(out);
  assert.equal(idx.manifests.length, 1);
  const m = JSON.parse(member(out, `blobs/sha256/${idx.manifests[0]!.digest.slice(7)}`).toString());
  assert.equal(m.layers[0].mediaType, 'application/vnd.oci.image.layer.v1.tar+zstd');
});

// Docker 29's containerd image store looks an image up by its normalized name: an index entry named `busybox:1.37` loads
// and is listed, but `docker run busybox:1.37` asks for docker.io/library/busybox:1.37, finds nothing and pulls.
test('the image name is the normalized reference, as Docker\'s own save writes it', T, () => {
  const cases: [string, string][] = [
    ['busybox:1.37', 'docker.io/library/busybox:1.37'],
    ['user/app:2', 'docker.io/user/app:2'],
    ['docker.io/busybox:1', 'docker.io/library/busybox:1'],
    ['index.docker.io/library/busybox:1', 'docker.io/library/busybox:1'],
    ['ghcr.io/silgrid/polyforge-aihub:v0.3.0-rc.1', 'ghcr.io/silgrid/polyforge-aihub:v0.3.0-rc.1'],
    ['localhost:5000/a:1', 'localhost:5000/a:1'],
    ['localhost/a:1', 'localhost/a:1'],
    ['registry:5000/a', 'registry:5000/a:latest'],
    ['busybox', 'docker.io/library/busybox:latest'],
  ];
  for (const [tag, name] of cases) assert.equal(containerdName(tag), name, tag);
});

test('two different images → two index entries, one manifest blob each', T, async () => {
  const a = config('amd64');
  const b = config('arm64', { variant: 'v8' });
  const input = tar([[`blobs/sha256/${sha(a)}`, a], [`blobs/sha256/${sha(b)}`, b], [`blobs/sha256/${sha(gzLayer)}`, gzLayer],
    ['manifest.json', Buffer.from(JSON.stringify([
      { Config: `blobs/sha256/${sha(a)}`, RepoTags: ['x:amd'], Layers: [`blobs/sha256/${sha(gzLayer)}`] },
      { Config: `blobs/sha256/${sha(b)}`, RepoTags: ['x:arm'], Layers: [`blobs/sha256/${sha(gzLayer)}`] }]))]]);
  const { out } = await fixup(input);
  const idx = index(out);
  assert.deepEqual(idx.manifests.map(d => d.annotations?.['io.containerd.image.name']), ['docker.io/library/x:amd', 'docker.io/library/x:arm']);
  for (const d of idx.manifests) assert.ok(untar(out).members.has(`blobs/sha256/${d.digest.slice(7)}`));
});

// ---------------------------------------------------------------- whole output or none; another layout; interrupted
test('to standard output: completed in a temporary file under TMPDIR first; a refusal writes nothing; the temporary file goes', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const tmp = join(dir, 'tmp');
    mkdirSync(tmp);
    const good = cli(['--quiet'], kiriSave(), { TMPDIR: tmp });
    assert.equal(good.status, 0);
    assert.ok(good.stdout.equals((await fixup(kiriSave())).out));
    assert.deepEqual(readdirSync(tmp), []);
    const cfg = config();
    const forged = Buffer.from(gzLayer);
    forged[forged.length - 1] ^= 1;
    const bad = tar([[`blobs/sha256/${sha(cfg)}`, cfg], [`blobs/sha256/${sha(gzLayer)}`, forged],
      ['manifest.json', Buffer.from(JSON.stringify([{ Config: `blobs/sha256/${sha(cfg)}`, Layers: [`blobs/sha256/${sha(gzLayer)}`] }]))]]);
    const refused = cli(['--quiet', '-', '-'], bad, { TMPDIR: tmp });
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout.length, 0, 'no half archive on standard output');
    assert.match(refused.stderr.toString(), /does not match its name/);
    assert.deepEqual(readdirSync(tmp), []);
    // Without TMPDIR it uses /tmp (the run still succeeds).
    assert.equal(cli(['--quiet'], kiriSave()).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('another layout (not manifest.json + blobs/sha256): exit 3, nothing written, the reason on stderr; corruption stays exit 1', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const cfg = config();
    const classic = tar([['abc.json', cfg], ['abc/layer.tar', plainLayer],
      ['manifest.json', Buffer.from(JSON.stringify([{ Config: 'abc.json', RepoTags: ['x:1'], Layers: ['abc/layer.tar'] }]))]]);
    const noOs = kiriSave({ cfg: Buffer.from(JSON.stringify({ architecture: 'amd64' })) });
    const v7 = Buffer.from(classic);
    v7.fill(0, 257, 265);   // a pre-POSIX header: no ustar magic (checksum fixed below)
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : v7[i]!;
    v7.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
    for (const [name, input] of [['classic', classic], ['no os', noOs], ['v7 header', v7],
      ['no manifest.json', tar([[`blobs/sha256/${sha(cfg)}`, cfg]])]] as const) {
      writeFileSync(join(dir, 'in.tar'), input);
      const file = cli([join(dir, 'in.tar'), join(dir, 'out.tar')]);
      assert.equal(file.status, 3, `${name}: ${file.stderr}`);
      assert.equal(existsSync(join(dir, 'out.tar')), false, name);
      assert.match(file.stderr.toString(), /^oci-fixup: not completed: /, name);
      const pipe = cli([], input, { TMPDIR: dir });
      assert.equal(pipe.status, 3, name);
      assert.equal(pipe.stdout.length, 0, name);
    }
    assert.deepEqual(readdirSync(dir), ['in.tar']);
    const truncated = kiriSave().subarray(0, 700);
    assert.equal(cli([], truncated).status, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The signal comes the moment the output (OUT, or the stage directory for standard output) shows on disk, again and
// again: while the output's open may still be in flight, and as early as the run makes anything at all.
test('interrupted (SIGTERM, SIGINT): the partial OUT and the temporary file are removed, exit 143 / 130', { timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  const cases = [['SIGTERM', 143, 'out.tar'], ['SIGINT', 130, '-'], ['SIGTERM', 143, '-']] as const;
  try {
    for (let round = 0; round < 20 * cases.length; round++) {
      const [signal, code, out] = cases[round % cases.length]!;
      const tmp = join(dir, `tmp-${round}`);
      mkdirSync(tmp);
      const target = out === '-' ? '-' : join(dir, out);
      const child = spawn(process.execPath, [TOOL, '--quiet', '-', target], { env: { PATH: process.env.PATH ?? '', TMPDIR: tmp }, stdio: ['pipe', 'pipe', 'pipe'] });
      const exited = new Promise<number | null>(done => child.on('exit', c => done(c)));
      const input = kiriSave();
      child.stdin.write(input.subarray(0, 4096));   // half an archive: the tool waits for the rest
      const written = () => out === '-' ? readdirSync(tmp).length > 0 : existsSync(target);
      const deadline = Date.now() + 20_000;
      while (!written() && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
      assert.ok(written(), 'the output was created');
      child.kill(signal);
      assert.equal(await exited, code, `${signal} → ${code} (round ${round})`);
      assert.equal(existsSync(join(dir, 'out.tar')), false, `round ${round}`);
      assert.deepEqual(readdirSync(tmp), [], `round ${round}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an input that cannot be read: exit 1 with the reason, no output created', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'oci-fixup-'));
  try {
    const run = cli([join(dir, 'missing.tar'), join(dir, 'out.tar')]);
    assert.equal(run.status, 1);
    assert.match(run.stderr.toString(), /^oci-fixup: ENOENT/);
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
