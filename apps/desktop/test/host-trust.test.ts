// The pinned-certificate verdicts (main/host-trust.ts): a partition's answer depends only on the leaf's SHA-256
// matching the pinned certificate — no name, no system root — and a partition without a pin leaves it to Chromium.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { X509Certificate, createHash } from 'node:crypto';
import { parseHostCert } from '@polyforge/host';
import { ACCEPT, certificateChain, certSha256, CHROMIUM, REJECT, verdict } from '../src/main/host-trust.ts';
import type { ChainCertificate } from '../src/main/host-trust.ts';
import { selfSigned } from './self-signed.ts';

const pinned = selfSigned('box.example.com').cert;
const other = selfSigned('another.example.com').cert;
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
