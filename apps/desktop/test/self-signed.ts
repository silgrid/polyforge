import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A self-signed certificate and its key as PEM for `name`, a DNS name or an IPv4 address, valid two days. */
export function selfSigned(name = '127.0.0.1') {
  const dir = mkdtempSync(join(tmpdir(), 'pf-self-signed-'));
  const key = join(dir, 'server.key'), cert = join(dir, 'server.crt');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '2', '-nodes', '-keyout', key, '-out', cert,
      '-subj', `/CN=${name}`, '-addext', `subjectAltName=${/^[\d.]+$/.test(name) ? 'IP' : 'DNS'}:${name}`], { stdio: 'ignore' });
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
