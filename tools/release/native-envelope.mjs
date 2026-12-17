#!/usr/bin/env node
import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { readNativeRelease } from '@polyforge/host';
import { createEnvelope, keyIdFor, verifyEnvelope } from './lib/envelope.mjs';
import { parseReleasePayloadVersion } from '../../packages/contract/src/release-order.mjs';

const kind = 'native-host';
const platforms = ['linux/amd64', 'linux/arm64', 'darwin/arm64'];
const selection = ['tar', 'channel', 'version', 'platform', 'min-client', 'public-key'];
const usage = 'Usage: node tools/release/native-envelope.mjs sign|verify --tar TAR --channel release|rc|dev|test --version V\n'
  + `  --platform ${platforms.join('|')} --min-client V --public-key PEM\n`
  + '  sign: --sha256 HEX --published UTC --out FILE (private PEM on stdin)\n'
  + '  verify: --envelope FILE';

function checkTar(tar, digest, { version, platform, minClient }) {
  const release = readNativeRelease(tar, digest);
  if (release.version !== version || release.platform !== platform || release.minClient !== minClient) {
    throw new Error('Native tar release metadata mismatch (version, platform or minClient)');
  }
}

function main([command, ...args]) {
  if (command !== 'sign' && command !== 'verify') throw new Error(usage);
  const names = [...selection, ...(command === 'sign' ? ['sha256', 'published', 'out'] : ['envelope'])];
  const { values: o } = parseArgs({ args, options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
  if (names.some(name => !o[name])) throw new Error(usage);
  const { tar, version, platform, channel } = o;
  const minClient = o['min-client'];
  if (!['release', 'rc', 'dev', 'test'].includes(channel)) throw new Error('Expected channel release, rc, dev or test');
  // test is the release kit's rehearsal channel: its own throwaway key, under its own key name.
  const keyName = channel === 'test' ? 'test' : 'dev';
  if (!platforms.includes(platform)) throw new Error('Expected a supported native host platform');
  const versionKind = parseReleasePayloadVersion(version)?.kind;
  if (!parseReleasePayloadVersion(minClient) || (channel === 'dev' ? versionKind !== 'dev' : !['stable', 'rc'].includes(versionKind))) {
    throw new Error(channel === 'dev' ? 'Expected a dev host version and a valid minClient version'
      : 'Expected a stable or RC host version and a valid minClient version');
  }
  const publicKey = createPublicKey(readFileSync(o['public-key']));
  const expect = { keyId: keyIdFor(publicKey, keyName), kind, channel, version };
  const selected = { version, platform, minClient };
  if (command === 'sign') {
    checkTar(tar, o.sha256, selected);
    const payload = { schema: 1, kind, channel, version, published: o.published, platform, minClient, sha256: o.sha256 };
    writeFileSync(o.out, createEnvelope(Buffer.from(JSON.stringify(payload)), createPrivateKey(readFileSync(0)), keyName),
      { flag: 'wx', mode: 0o644 });
  } else {
    const { payload, payloadBytes } = verifyEnvelope(readFileSync(o.envelope), publicKey, expect);
    if (payload.schema !== 1) throw new Error('Expected native-host schema 1');
    if (payload.platform !== platform || payload.minClient !== minClient) throw new Error('Signed platform or minClient mismatch');
    checkTar(tar, payload.sha256, selected);
    process.stdout.write(payloadBytes);
  }
}

try { main(process.argv.slice(2)); }
catch (error) { console.error(`native-envelope: ${error.message}`); process.exitCode = 1; }
