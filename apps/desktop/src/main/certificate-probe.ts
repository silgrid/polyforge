// Reads a server's leaf certificate with one TLS handshake (no verification, no HTTP request): the certificate dialog
// in WorkstationDialog shows its fingerprint and commands, then retries/ adds with the PEM pinned by parseHostCert.
import { connect as tlsConnect } from 'node:tls';
import { isIP } from 'node:net';
import { X509Certificate } from 'node:crypto';

/** One TLS handshake to `origin`'s host:port; the leaf certificate as PEM, its SHA-256 and expiry month, or undefined. */
export async function probeServerCertificate(origin: string, timeoutMs = 5000): Promise<{
  pem: string; fingerprint256: string; validTo?: string;
} | undefined> {
  let url: URL;
  try { url = new URL(origin); } catch { return undefined; }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
  return new Promise(resolve => {
    let done = false;
    const finish = (value: { pem: string; fingerprint256: string; validTo?: string } | undefined) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(value);
    };
    const socket = tlsConnect({ host, port, ...(isIP(host) ? {} : { servername: host }), rejectUnauthorized: false, timeout: timeoutMs });
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate(false);
        if (!peer || !peer.raw) return finish(undefined);
        const lines = peer.raw.toString('base64').match(/.{1,64}/g);
        if (!lines) return finish(undefined);
        const pem = `-----BEGIN CERTIFICATE-----\n${lines.join('\n')}\n-----END CERTIFICATE-----\n`;
        const cert = new X509Certificate(pem);
        const date = new Date(cert.validTo);
        const validTo = Number.isNaN(date.getTime()) ? undefined
          : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
        finish({ pem, fingerprint256: cert.fingerprint256, ...(validTo !== undefined && { validTo }) });
      } catch {
        finish(undefined);
      }
    });
    socket.once('error', () => finish(undefined));
    socket.once('timeout', () => finish(undefined));
  });
}
