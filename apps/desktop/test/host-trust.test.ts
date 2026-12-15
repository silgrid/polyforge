// The pinned-certificate verdicts (main/host-trust.ts): a partition's answer depends only on the leaf's SHA-256
// matching the pinned certificate — no name, no system root — and a partition without a pin leaves it to Chromium.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { X509Certificate, createHash } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';
import { ACCEPT, certificateChain, certSha256, CHROMIUM, REJECT, verdict } from '../src/main/host-trust.ts';
import type { ChainCertificate } from '../src/main/host-trust.ts';

/** A self-signed certificate, as openssl makes it in a temporary directory; a couple of days keep it valid at `now`. */
function signed(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'host-trust-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes',
      '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`), '-subj', `/CN=${name}`]);
    return readFileSync(join(dir, `${name}.crt`), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const pinned = signed('box.example.com');
const other = signed('another.example.com');
const pin = parseHostCert(pinned)!;
assert.ok(pin, 'the openssl certificate must parse');
const leaf = (pem: string, issuer?: ChainCertificate): ChainCertificate => ({ data: pem, ...(issuer && { issuerCert: issuer }) });
const chainOf = (pem: string) => leaf(pinned, leaf(pem));

test('a leaf whose SHA-256 is the pinned certificate\'s is accepted; any other certificate is refused', () => {
  assert.equal(verdict(pinned, { certificate: leaf(pinned) }), ACCEPT);
  assert.equal(verdict(pinned, { certificate: chainOf(other) }), ACCEPT, 'the pinned leaf is accepted wherever it sits');
  assert.equal(verdict(pinned, { certificate: leaf(other) }), REJECT);
  assert.equal(verdict(pinned, { certificate: leaf(other, leaf(pinned)) }), REJECT, 'another leaf before the pinned certificate is refused');
});

test('a partition without a readable pin leaves the answer to Chromium', () => {
  assert.equal(verdict(undefined, { certificate: leaf(other) }), CHROMIUM);
  assert.equal(verdict('not a certificate', { certificate: leaf(other) }), CHROMIUM);
  assert.equal(verdict('', { certificate: leaf(pinned) }), CHROMIUM);
});

test('certSha256 is the pinned form\'s DER digest, the partition name\'s suffix', () => {
  assert.equal(certSha256(pin.pem), createHash('sha256').update(new X509Certificate(pin.pem).raw).digest('hex'));
  assert.match(certSha256(pin.pem), /^[0-9a-f]{64}$/);
});

test('the chain a verify proc reads cuts loops and never grows past the pinned kind\'s depth', () => {
  const self: ChainCertificate = { data: pinned };
  self.issuerCert = self;
  assert.deepEqual(certificateChain(self), [pinned]);
  assert.deepEqual(certificateChain(undefined), []);
  const long = leaf('one', leaf('two', leaf('three', leaf('four', leaf('five')))));
  assert.deepEqual(certificateChain(long), ['one', 'two', 'three', 'four']);
  assert.deepEqual(certificateChain({} as ChainCertificate), [], 'a link without PEM ends the chain');
});
