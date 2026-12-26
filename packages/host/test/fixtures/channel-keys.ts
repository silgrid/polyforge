import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import type { Channel } from '../../src/channel.ts';

/** A throwaway rc channel and what signs its envelopes: the published key's private half never leaves the release machine. */
export function testChannel(name = 'test'): { channel: Channel; envelope(payload: object | Buffer, keyName?: string): Buffer } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const keyId = `${name}-${createHash('sha256').update(der).digest('hex').slice(0, 16)}`;
  const channel: Channel = {
    name: 'rc', origin: 'https://dl.example.test', root: '/channels/rc', home: 'https://www.example.test',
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

export const hostPayload = (version: string, extra: object = {}) => ({
  schema: 1, kind: 'native-host', channel: 'rc', version, published: '2026-12-02T11:45:23Z', platform: 'linux/amd64',
  minClient: '0.3.0-rc.5', sha256: 'a'.repeat(64), ...extra,
});
