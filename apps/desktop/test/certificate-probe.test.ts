// carries: apps/desktop/src/main/certificate-probe.ts
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { createServer as createTlsServer } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { probeServerCertificate } from '../src/main/certificate-probe.ts';
import { parseHostCert } from '@polyforge/host';
import { selfSigned } from './self-signed.ts';

const { cert, key } = selfSigned();

test('probeServerCertificate reads the leaf PEM, fingerprint and expiry month from a self-signed TLS server', async () => {
  const server = createTlsServer({ cert, key }, socket => socket.end());
  const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  try {
    const probed = await probeServerCertificate(`https://127.0.0.1:${port}`);
    const parsed = parseHostCert(cert)!;
    const x509 = new X509Certificate(cert);
    const date = new Date(x509.validTo);
    assert.deepEqual(probed, {
      pem: parsed.pem,
      fingerprint256: x509.fingerprint256,
      validTo: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`,
    });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('probeServerCertificate returns undefined when nothing answers', async () => {
  const server = createTlsServer({ cert, key }, socket => socket.end());
  const port = await new Promise<number>(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.equal(await probeServerCertificate(`https://127.0.0.1:${port}`, 500), undefined);
});
