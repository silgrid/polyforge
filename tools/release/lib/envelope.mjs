#!/usr/bin/env node
// Signs the self-hosted distribution channels' single-file envelopes and computes key ids; reading one is
// packages/contract/src/envelope.ts (its header holds the format), which verifyEnvelope wraps with Node's Ed25519. A
// tree that runs this file carries that module and what it imports (versions.ts, release-order.mjs) beside it.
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
import { checkPayload, EnvelopeError, maxEnvelopeBytes, readEnvelope } from '../../../packages/contract/src/envelope.ts';

const MAX_KEY_INPUT = 8192;
const namePattern = /^[a-z][a-z0-9]{0,15}$/;

export { checkPayload, EnvelopeError, maxEnvelopeBytes };
const fail = message => { throw new EnvelopeError('manifest-invalid', message); };

/** The key id of PUBLIC_KEY (a KeyObject or PEM) under NAME: NAME-<first 16 hex of sha256(SPKI DER)>. */
export function keyIdFor(publicKey, name) {
  if (!namePattern.test(name ?? '')) fail(`Invalid key name: ${JSON.stringify(name)} (want ${namePattern}).`);
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  if (key.asymmetricKeyType !== 'ed25519') fail('Expected an Ed25519 public key.');
  return `${name}-${createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16)}`;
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
  if (envelope.length > maxEnvelopeBytes) fail(`Envelope exceeds ${maxEnvelopeBytes} bytes.`);
  return envelope;
}

/**
 * Verifies ENVELOPE_BYTES with PUBLIC_KEY (PEM or KeyObject): its key id must name this public key, and EXPECT's
 * fields (keyId, kind, channel, version) hold when given. Returns {keyId, payloadBytes, payload}; throws EnvelopeError.
 */
export function verifyEnvelope(envelopeBytes, publicKey, expect = {}) {
  const key = typeof publicKey === 'string' || Buffer.isBuffer(publicKey) ? createPublicKey(publicKey) : publicKey;
  const { keyId, payloadBytes, payload } = readEnvelope(envelopeBytes, expect,
    (bytes, signature) => verify(null, bytes, key, signature), name => keyIdFor(key, name));
  return { keyId, payloadBytes: Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength), payload };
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
