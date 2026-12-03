// A throwaway channel identity for tests: the dev private key never leaves the release machine.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { Channel } from '../../src/main/channel.ts';

/** A throwaway channel identity with its private key (the dev key never leaves the release machine). */
export function testChannel(name = 'test'): { channel: Channel; envelope(payload: object | Buffer, keyName?: string): Buffer } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = `${name}-${createHash('sha256').update(der).digest('hex').slice(0, 16)}`;
  const channel: Channel = {
    name: 'dev', origin: 'https://dl.example.test', root: '/channels/dev', home: 'https://www.example.test',
    keyId, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  return {
    channel,
    envelope(payload, keyName = name) {
      const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
      const id = `${keyName}-${keyId.split('-')[1]}`;
      return Buffer.from(JSON.stringify({ key: id, payload: bytes.toString('base64'), signature: sign(null, bytes, privateKey).toString('base64') }) + '\n');
    },
  };
}

export const macPayload = (version: string, extra: object = {}) => ({
  schema: 2, kind: 'mac-app', channel: 'dev', version, published: '2026-12-02T11:45:23Z', arch: 'arm64', minMacOS: '14.0',
  signing: 'adhoc', file: `Polyforge-${version}-arm64.zip`, size: 344095016, sha256: 'a'.repeat(64), ...extra,
});

