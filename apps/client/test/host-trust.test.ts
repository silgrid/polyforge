// A remote host partition's network (main/host-trust.ts): its proxy mode as saved, and an HTTPS host's internal CA
// trusted in that host's partition only, for certificates issued under it to the host's own name.
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import test from 'node:test';
import { ACCEPT, certificateChain, CHROMIUM, hostCa, HostPartitions, issuedUnder, MAX_CA_BYTES, verdict } from '../src/main/host-trust.ts';
import type { ChainCertificate, PartitionSession, ProxyMode } from '../src/main/host-trust.ts';
import {
  caLeaf, clientLeaf, directLeaf, intermediate, ipLeaf, nameLeaf, otherLeaf, otherRoot, root,
} from './host-trust-certs.ts';

/** Electron's Certificate as a verify proc gets it: the server's, then each issuer it sent. */
function served(...pems: string[]): ChainCertificate {
  return pems.reduceRight<ChainCertificate | undefined>((issuerCert, data) => ({ data, ...(issuerCert && { issuerCert }) }), undefined)!;
}

test('hostCa takes exactly one CA certificate and gives its PEM and SHA-256 fingerprint', () => {
  const found = hostCa(root.pem);
  assert.deepEqual(found, { pem: root.pem.endsWith('\n') ? root.pem : `${root.pem}\n`, fingerprint: new X509Certificate(root.pem).fingerprint256 });
  assert.match(found!.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  // As docker exec cat prints it, CRLF or surrounded by blank lines: the same certificate.
  assert.equal(hostCa(`\n${root.pem.replaceAll('\n', '\r\n')}\n\n`)?.pem, found!.pem);
  for (const refused of [ipLeaf.pem, `${root.pem}${intermediate.pem}`, `junk\n${root.pem}`, root.pem.replace(/\n[A-Za-z0-9+/]{16}/, '\nAAAAAAAAAAAAAAAA'),
    '', `${root.pem}${' '.repeat(MAX_CA_BYTES)}`, undefined, 42]) {
    assert.equal(hostCa(refused), undefined, String(refused).slice(0, 40));
  }
});

test('issuedUnder: a server certificate for the host\'s own name, through its chain up to the CA, valid now', () => {
  const chain = [ipLeaf.pem, intermediate.pem];
  assert.equal(issuedUnder('172.17.0.4', chain, root.pem), true);
  assert.equal(issuedUnder('office.example.com', [nameLeaf.pem, intermediate.pem], root.pem), true);
  assert.equal(issuedUnder('OFFICE.example.com', [nameLeaf.pem, intermediate.pem], root.pem), true);
  assert.equal(issuedUnder('office.example.com', [directLeaf.pem], root.pem), true);
  // Another name or address, another CA, a chain the server cut short, a leaf that is a CA or not for servers.
  assert.equal(issuedUnder('172.17.0.5', chain, root.pem), false);
  assert.equal(issuedUnder('evil.example.com', [nameLeaf.pem, intermediate.pem], root.pem), false);
  assert.equal(issuedUnder('172.17.0.4', chain, otherRoot.pem), false);
  assert.equal(issuedUnder('172.17.0.4', [otherLeaf.pem], root.pem), false);
  assert.equal(issuedUnder('172.17.0.4', [ipLeaf.pem], root.pem), false);
  assert.equal(issuedUnder('172.17.0.4', [otherLeaf.pem, intermediate.pem], root.pem), false);
  assert.equal(issuedUnder('office.example.com', [caLeaf.pem, intermediate.pem], root.pem), false);
  assert.equal(issuedUnder('office.example.com', [clientLeaf.pem, intermediate.pem], root.pem), false);
  assert.equal(issuedUnder('172.17.0.4', [], root.pem), false);
  assert.equal(issuedUnder('172.17.0.4', ['junk'], root.pem), false);
  assert.equal(issuedUnder('172.17.0.4', chain, 'junk'), false);
  // Outside the certificates' validity.
  assert.equal(issuedUnder('172.17.0.4', chain, root.pem, new Date(Date.now() + 20 * 365 * 86_400_000)), false);
  assert.equal(issuedUnder('172.17.0.4', chain, root.pem, new Date(Date.now() - 86_400_000)), false);
});

test('certificateChain follows issuerCert from the server\'s certificate, a loop cut', () => {
  assert.deepEqual(certificateChain(served(ipLeaf.pem, intermediate.pem, root.pem)), [ipLeaf.pem, intermediate.pem, root.pem]);
  const loop: ChainCertificate = { data: ipLeaf.pem };
  loop.issuerCert = { data: intermediate.pem, issuerCert: loop };
  assert.deepEqual(certificateChain(loop), [ipLeaf.pem, intermediate.pem]);
  assert.deepEqual(certificateChain(undefined), []);
});

/** A partition's session as far as host-trust uses it, recording what it was told. */
function partition() {
  const calls: string[] = [];
  let proc: Parameters<PartitionSession['setCertificateVerifyProc']>[0] = null;
  const session: PartitionSession = {
    async setProxy(config) { calls.push(`proxy ${config.mode}`); },
    setCertificateVerifyProc(next) { calls.push('verify proc'); proc = next; },
    async closeAllConnections() { calls.push('close'); },
  };
  /** What the partition's verify proc answers for a handshake with `hostname` presenting `certificate`. */
  const verify = (hostname: string, certificate: ChainCertificate) => new Promise<number>(resolve => proc!({ hostname, certificate }, resolve));
  return { session, calls, verify };
}

test('a partition trusts the CA it was made for, for its origin\'s own name only; anything else is Chromium\'s own check', async () => {
  const office = 'https://172.17.0.4:8443';
  const partitions = new HostPartitions(() => 'system');
  const own = partition();
  const plain = partition();
  const other = partition();
  await partitions.prepare(own.session, office, root.pem);
  await partitions.prepare(plain.session, office);
  await partitions.prepare(other.session, 'https://172.17.0.4:9443');
  const chain = served(ipLeaf.pem, intermediate.pem);
  assert.equal(await own.verify('172.17.0.4', chain), ACCEPT);
  // The same origin's partition without the CA, another host's partition: not trusted there.
  assert.equal(await plain.verify('172.17.0.4', chain), CHROMIUM);
  assert.equal(await other.verify('172.17.0.4', chain), CHROMIUM);
  // Another name than the origin's, another CA, a leaf alone: left to Chromium, which refuses them.
  assert.equal(await own.verify('172.17.0.5', served(ipLeaf.pem, intermediate.pem)), CHROMIUM);
  assert.equal(await own.verify('172.17.0.4', served(otherLeaf.pem)), CHROMIUM);
  assert.equal(await own.verify('172.17.0.4', served(ipLeaf.pem)), CHROMIUM);
  assert.equal(verdict('https://office.example.com', root.pem, { hostname: 'office.example.com', certificate: served(nameLeaf.pem, intermediate.pem) }), ACCEPT);
  assert.equal(verdict('https://office.example.com', undefined, { hostname: 'office.example.com', certificate: served(nameLeaf.pem, intermediate.pem) }), CHROMIUM);
  // Its first use fixes a partition's CA (main/index.ts names partitions after it): a later prepare changes nothing.
  await partitions.prepare(own.session, office, otherRoot.pem);
  assert.deepEqual(own.calls.filter(call => call === 'verify proc'), ['verify proc']);
  assert.equal(await own.verify('172.17.0.4', chain), ACCEPT);
});

test('the proxy mode is applied before a partition\'s first request and again after a change, which reopens its connections', async () => {
  const origin = 'https://office.example.com';
  let mode: ProxyMode = 'system';
  const partitions = new HostPartitions(() => mode);
  const { session, calls, verify } = partition();
  await partitions.prepare(session, origin, root.pem);
  await partitions.prepare(session, origin, root.pem);
  assert.deepEqual(calls, ['verify proc', 'proxy system']);
  // 直连: the new mode, the open connections closed; the verify proc and its CA stay.
  mode = 'direct';
  await partitions.changed(session, origin, root.pem);
  assert.deepEqual(calls.slice(2), ['proxy direct', 'close']);
  await partitions.prepare(session, origin, root.pem);
  assert.equal(calls.length, 4);
  assert.equal(await verify('office.example.com', served(nameLeaf.pem, intermediate.pem)), ACCEPT);
  // Back to the system proxy.
  mode = 'system';
  await partitions.changed(session, origin, root.pem);
  assert.deepEqual(calls.slice(4), ['proxy system', 'close']);
  // A partition never used before gets its proc and mode with the change.
  const fresh = partition();
  await partitions.changed(fresh.session, origin);
  assert.deepEqual(fresh.calls, ['verify proc', 'proxy system', 'close']);
});
