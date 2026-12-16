// carries: apps/desktop/src/main/certificate-probe.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createTlsServer } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { probeServerCertificate } from '../src/main/certificate-probe.ts';
import { parseHostCert } from '@polyforge/host';

const dir = mkdtempSync(join(tmpdir(), 'pf-cert-probe-'));
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
  '-keyout', join(dir, 'server.key'), '-out', join(dir, 'server.crt'), '-subj', '/CN=127.0.0.1']);
const cert = readFileSync(join(dir, 'server.crt'), 'utf8');
const key = readFileSync(join(dir, 'server.key'), 'utf8');
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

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
