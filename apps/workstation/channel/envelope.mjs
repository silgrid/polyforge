#!/usr/bin/env node
// Signed single-file envelopes of the self-hosted distribution channel (plan-distribution v2 §4.2):
//   {"key":"<name>-<first 16 hex of sha256(public key SPKI DER)>","payload":"<base64(payload bytes)>","signature":"<base64(64-byte Ed25519)>"}
// The signature covers the payload's raw bytes; a reader verifies first and parses the payload afterwards (no JSON
// canonicalisation). Every payload carries schema, kind, channel, version and published.
//
// CLI (exit 0 = ok, 1 = refused / invalid, 2 = usage):
//   node envelope.mjs key-id --name NAME --public-key PEM
//   node envelope.mjs sign --name NAME PAYLOAD OUT [PAYLOAD OUT ...] < PRIVATE_KEY_PEM
//       The Ed25519 private key is read from standard input only (never argv, environment or a file path). One
//       process signs every envelope of a release. OUT must not exist yet: an envelope is never overwritten.
//   node envelope.mjs verify --public-key PEM [--key-id ID] [--kind K] [--channel C] [--version V] ENVELOPE [--payload-out FILE]
//       Verifies and prints the payload bytes (to stdout, or FILE).
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const MAX_ENVELOPE_BYTES = 64 * 1024;
const MAX_KEY_INPUT = 8192;
const namePattern = /^[a-z][a-z0-9]{0,15}$/;
const keyIdPattern = /^([a-z][a-z0-9]{0,15})-([0-9a-f]{16})$/;
const wordPattern = /^[a-z][a-z0-9-]{0,31}$/;
// X.Y.Z with an optional pre-release (0.3.0-dev.28); no build metadata, no leading zeros in the numbers.
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const publishedPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

export class EnvelopeError extends Error {}
const fail = message => { throw new EnvelopeError(message); };

/** The key id of PUBLIC_KEY (a KeyObject or PEM) under NAME: NAME-<first 16 hex of sha256(SPKI DER)>. */
export function keyIdFor(publicKey, name) {
  if (!namePattern.test(name ?? '')) fail(`Invalid key name: ${JSON.stringify(name)} (want ${namePattern}).`);
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  if (key.asymmetricKeyType !== 'ed25519') fail('Expected an Ed25519 public key.');
  return `${name}-${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16)}`;
}

/** Parses and checks payload bytes: a JSON object with schema, kind, channel, version and published. Returns it. */
export function checkPayload(bytes, expect = {}) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { fail('Payload is not UTF-8.'); }
  let payload;
  try { payload = JSON.parse(text); } catch { fail('Payload is not JSON.'); }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) fail('Payload is not a JSON object.');
  if (!Number.isSafeInteger(payload.schema) || payload.schema < 1) fail('Payload schema must be a positive integer.');
  for (const field of ['kind', 'channel']) {
    if (typeof payload[field] !== 'string' || !wordPattern.test(payload[field])) fail(`Payload ${field} is missing or invalid.`);
  }
  if (typeof payload.version !== 'string' || !versionPattern.test(payload.version)) fail('Payload version is missing or invalid.');
  if (typeof payload.published !== 'string' || !publishedPattern.test(payload.published)
      || Number.isNaN(Date.parse(payload.published)) || new Date(payload.published).toISOString().slice(0, 19) + 'Z' !== payload.published) {
    fail('Payload published must be a UTC time like 2026-12-20T03:00:00Z.');
  }
  for (const field of ['kind', 'channel', 'version']) {
    if (expect[field] !== undefined && payload[field] !== expect[field]) {
      fail(`Payload ${field} is ${JSON.stringify(payload[field])}, expected ${JSON.stringify(expect[field])}.`);
    }
  }
  return payload;
}

/** Envelope bytes for PAYLOAD_BYTES, signed with PRIVATE_KEY (Ed25519 KeyObject) under key NAME. */
export function createEnvelope(payloadBytes, privateKey, name) {
  if (privateKey?.asymmetricKeyType !== 'ed25519' || privateKey.type !== 'private') fail('Expected an Ed25519 private key.');
  checkPayload(payloadBytes);
  const envelope = Buffer.from(JSON.stringify({
    key: keyIdFor(createPublicKey(privateKey), name),
    payload: Buffer.from(payloadBytes).toString('base64'),
    signature: sign(null, payloadBytes, privateKey).toString('base64'),
  }) + '\n');
  if (envelope.length > MAX_ENVELOPE_BYTES) fail(`Envelope exceeds ${MAX_ENVELOPE_BYTES} bytes.`);
  return envelope;
}

function strictBase64(value, what) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) fail(`Envelope ${what} is not base64.`);
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value) fail(`Envelope ${what} is not canonical base64.`);
  return bytes;
}

/**
 * Verifies ENVELOPE_BYTES with PUBLIC_KEY (PEM or KeyObject). The envelope's key id must name this public key
 * (and equal EXPECT.keyId when given). Returns {keyId, payloadBytes, payload}; throws EnvelopeError otherwise.
 */
export function verifyEnvelope(envelopeBytes, publicKey, expect = {}) {
  if (envelopeBytes.length > MAX_ENVELOPE_BYTES) fail(`Envelope exceeds ${MAX_ENVELOPE_BYTES} bytes.`);
  let envelope;
  try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(envelopeBytes)); } catch { fail('Envelope is not JSON.'); }
  if (envelope === null || typeof envelope !== 'object' || Array.isArray(envelope)) fail('Envelope is not a JSON object.');
  const keys = Object.keys(envelope).sort().join(',');
  if (keys !== 'key,payload,signature') fail(`Envelope must have exactly key, payload, signature (has ${keys}).`);
  const match = typeof envelope.key === 'string' && keyIdPattern.exec(envelope.key);
  if (!match) fail('Envelope key id is invalid.');
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  if (envelope.key !== keyIdFor(key, match[1])) fail(`Envelope key ${envelope.key} is not this public key.`);
  if (expect.keyId !== undefined && envelope.key !== expect.keyId) fail(`Envelope key is ${envelope.key}, expected ${expect.keyId}.`);
  const payloadBytes = strictBase64(envelope.payload, 'payload');
  const signature = strictBase64(envelope.signature, 'signature');
  if (signature.length !== 64) fail('Envelope signature is not 64 bytes.');
  if (!verify(null, payloadBytes, key, signature)) fail('Envelope signature does not verify.');
  return { keyId: envelope.key, payloadBytes, payload: checkPayload(payloadBytes, expect) };
}

async function readPrivateKeyFromStdin() {
  const parts = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_KEY_INPUT) fail('Private key input is too large.');
    parts.push(chunk);
  }
  let key;
  try { key = createPrivateKey(Buffer.concat(parts)); } catch { fail('Expected an Ed25519 private key PEM on standard input.'); }
  if (key.asymmetricKeyType !== 'ed25519') fail('Expected an Ed25519 private key PEM on standard input.');
  return key;
}

class UsageError extends Error {}
function options(args, known) {
  const named = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const name = args[i].slice(2);
      if (!known.includes(name) || i + 1 >= args.length || name in named) throw new UsageError(`Bad option ${args[i]}.`);
      named[name] = args[++i];
    } else positional.push(args[i]);
  }
  return { named, positional };
}

async function main([command, ...args]) {
  if (command === 'key-id') {
    const { named, positional } = options(args, ['name', 'public-key']);
    if (positional.length || !named.name || !named['public-key']) throw new UsageError('key-id --name NAME --public-key PEM');
    process.stdout.write(keyIdFor(readFileSync(named['public-key']), named.name) + '\n');
  } else if (command === 'sign') {
    const { named, positional } = options(args, ['name']);
    if (!named.name || !positional.length || positional.length % 2) throw new UsageError('sign --name NAME PAYLOAD OUT [PAYLOAD OUT ...] < PRIVATE_KEY_PEM');
    if (!namePattern.test(named.name)) fail(`Invalid key name: ${JSON.stringify(named.name)}.`);
    const key = await readPrivateKeyFromStdin();
    const envelopes = [];
    for (let i = 0; i < positional.length; i += 2) {   // sign everything first: nothing is written unless all sign
      try { envelopes.push([positional[i + 1], createEnvelope(readFileSync(positional[i]), key, named.name)]); }
      catch (error) { fail(`${positional[i]}: ${error.message}`); }
    }
    for (const [out, bytes] of envelopes) writeFileSync(out, bytes, { flag: 'wx', mode: 0o644 });
    process.stdout.write(`signed ${envelopes.length} envelope(s) with ${keyIdFor(createPublicKey(key), named.name)}\n`);
  } else if (command === 'verify') {
    const { named, positional } = options(args, ['public-key', 'key-id', 'kind', 'channel', 'version', 'payload-out']);
    if (positional.length !== 1 || !named['public-key']) throw new UsageError('verify --public-key PEM [--key-id ID] [--kind K] [--channel C] [--version V] ENVELOPE [--payload-out FILE]');
    const { payloadBytes } = verifyEnvelope(readFileSync(positional[0]), readFileSync(named['public-key']), {
      keyId: named['key-id'], kind: named.kind, channel: named.channel, version: named.version,
    });
    if (named['payload-out']) writeFileSync(named['payload-out'], payloadBytes, { flag: 'wx', mode: 0o644 });
    else process.stdout.write(payloadBytes);
  } else {
    throw new UsageError('Usage: envelope.mjs key-id|sign|verify … (see the header of envelope.mjs)');
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`envelope.mjs: ${error.message}`);
    process.exitCode = error instanceof UsageError ? 2 : 1;
  }
}
