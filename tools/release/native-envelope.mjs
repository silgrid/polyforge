#!/usr/bin/env node
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { verifyNativeTar } from '../../apps/workstation/bundle/native-layout.mjs';
import { createEnvelope, keyIdFor, MAX_ENVELOPE_BYTES, verifyEnvelope } from '../../apps/workstation/channel/envelope.mjs';
import { parseReleasePayloadVersion } from '../../packages/shared/src/release-order.mjs';

const kind = 'native-host';
const keyName = 'dev';
const platforms = ['linux/amd64', 'linux/arm64', 'darwin/arm64'];
const selection = ['tar', 'channel', 'version', 'platform', 'min-client', 'public-key'];
const usage = 'Usage: node tools/release/native-envelope.mjs sign|verify --tar TAR --channel release|rc --version V\n'
  + `  --platform ${platforms.join('|')} --min-client V --public-key PEM\n`
  + '  sign: --sha256 HEX --published UTC --out FILE (private PEM on stdin)\n'
  + '  verify: --envelope FILE';

function requireDigest(value) {
  if (typeof value !== 'string' || value.length !== 64 || !/^[a-f0-9]+$/.test(value)) {
    throw new Error('Expected a lowercase SHA-256');
  }
}

function checkTar(tar, digest, { version, platform, minClient }) {
  requireDigest(digest);
  const { release } = verifyNativeTar(tar, digest);
  if (release.version !== version || release.platform !== platform || release.minClient !== minClient) {
    throw new Error('Native tar release metadata mismatch (version, platform or minClient)');
  }
}

function readEnvelope(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error('Expected a regular envelope file');
    const bytes = Buffer.alloc(MAX_ENVELOPE_BYTES + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!n) break;
      offset += n;
    }
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}

async function stdinKey() {
  const chunks = [];
  let size = 0;
  for await (const bytes of process.stdin) {
    size += bytes.length;
    if (size > 8192) throw new Error('Private key input is too large');
    chunks.push(bytes);
  }
  try { return createPrivateKey(Buffer.concat(chunks)); }
  catch { throw new Error('Expected an Ed25519 private key PEM on standard input'); }
}

function writeNew(path, bytes) {
  const dir = mkdtempSync(join(dirname(path), '.native-envelope-'));
  try {
    const staged = join(dir, 'envelope');
    writeFileSync(staged, bytes, { mode: 0o644 });
    linkSync(staged, path);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function main([command, ...args]) {
  if (command !== 'sign' && command !== 'verify') throw new Error(usage);
  const names = [...selection, ...(command === 'sign' ? ['sha256', 'published', 'out'] : ['envelope'])];
  const { values: o, tokens } = parseArgs({ args, tokens: true,
    options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
  if (tokens.length !== names.length || names.some(name => !o[name])) throw new Error(usage);
  const { tar, version, platform, channel } = o;
  const minClient = o['min-client'];
  if (channel !== 'release' && channel !== 'rc') throw new Error('Expected channel release or rc');
  if (!platforms.includes(platform)) throw new Error('Expected a supported native host platform');
  if (!['stable', 'rc'].includes(parseReleasePayloadVersion(version)?.kind) || !parseReleasePayloadVersion(minClient)) {
    throw new Error('Expected a stable or RC host version and a valid minClient version');
  }
  const publicPem = readFileSync(o['public-key'], 'utf8');
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(publicPem)) {
    throw new Error('Expected an Ed25519 public key PEM');
  }
  const publicKey = createPublicKey(publicPem);
  const expect = { keyId: keyIdFor(publicKey, keyName), kind, channel, version };
  const selected = { version, platform, minClient };
  if (command === 'sign') {
    checkTar(tar, o.sha256, selected);
    const payload = { schema: 1, kind, channel, version, published: o.published, platform, minClient, sha256: o.sha256 };
    const envelope = createEnvelope(Buffer.from(JSON.stringify(payload)), await stdinKey(), keyName);
    verifyEnvelope(envelope, publicKey, expect);
    writeNew(o.out, envelope);
  } else {
    const { payload, payloadBytes } = verifyEnvelope(readEnvelope(o.envelope), publicKey, expect);
    if (payload.schema !== 1) throw new Error('Expected native-host schema 1');
    if (payload.platform !== platform || payload.minClient !== minClient) throw new Error('Signed platform or minClient mismatch');
    if (Object.keys(payload).sort().join() !== 'channel,kind,minClient,platform,published,schema,sha256,version') {
      throw new Error('Unexpected native-host payload fields');
    }
    checkTar(tar, payload.sha256, selected);
    process.stdout.write(payloadBytes);
  }
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(`native-envelope: ${error.message}`); process.exitCode = 1; }
