// Throwaway certificates for the host trust tests, made with openssl into a temporary directory removed at exit: a root
// CA as Caddy's internal one is (EC P-256, CA:TRUE), an intermediate under it as Caddy serves it, server certificates
// under that for an IP address and a DNS name, and a second, unrelated CA with a server certificate of its own.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'pf-host-trust-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));

export type Issued = { pem: string; cert: string; key: string };
let serial = 0;

/** A certificate for `name` with the extensions `ext`, signed by `issuer` or by itself. */
function issue(name: string, ext: string, issuer?: Issued): Issued {
  const base = join(dir, `${++serial}`);
  const [key, csr, cert, extFile] = ['key', 'csr', 'crt', 'ext'].map(suffix => `${base}.${suffix}`);
  writeFileSync(extFile, ext);
  const openssl = (...args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  openssl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', key);
  openssl('req', '-new', '-key', key, '-subj', `/CN=${name}`, '-out', csr);
  openssl('x509', '-req', '-in', csr, '-days', '3650', '-set_serial', String(serial), '-extfile', extFile, '-out', cert,
    ...(issuer ? ['-CA', issuer.cert, '-CAkey', issuer.key] : ['-signkey', key]));
  return { pem: readFileSync(cert, 'utf8'), cert, key };
}

const caExt = 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n';
const serverExt = (san: string, usage = 'serverAuth') =>
  `basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=${usage}\nsubjectAltName=${san}\n`;

export const root = issue('Test Local Authority - Root', caExt);
export const intermediate = issue('Test Local Authority - Intermediate', caExt, root);
/** Caddy's case: an IP address host, its certificate under the intermediate. */
export const ipLeaf = issue('172.17.0.4', serverExt('IP:172.17.0.4'), intermediate);
export const nameLeaf = issue('office.example.com', serverExt('DNS:office.example.com'), intermediate);
/** Signed by the root itself, no intermediate. */
export const directLeaf = issue('office.example.com', serverExt('DNS:office.example.com'), root);
/** For client authentication only. */
export const clientLeaf = issue('office.example.com', serverExt('DNS:office.example.com', 'clientAuth'), intermediate);
/** A CA certificate where the server's belongs. */
export const caLeaf = issue('office.example.com', `${caExt}subjectAltName=DNS:office.example.com\n`, intermediate);
export const otherRoot = issue('Another Authority', caExt);
export const otherLeaf = issue('172.17.0.4', serverExt('IP:172.17.0.4'), otherRoot);
