import { createHash, X509Certificate } from 'node:crypto';

// The host's own HTTPS CA (dev.31 HTTPS-PHONE). A Linux host published on a non-loopback address serves HTTPS behind
// Caddy, which signs it with its internal CA; no phone trusts that CA. Caddy hands the station its root certificate —
// that one file, never the key beside it — on a listener inside the compose network only (Caddyfile.linux; the
// station's PF_STATION_HTTPS_CA_URL, compose.linux.yaml). The pairing QR code carries the certificate's SHA-256 and
// GET /api/devices/ca hands the certificate to the phone app before it pairs (devices.ts); the app trusts it for that
// one host only. Read on each use: a replaced CA volume shows at once, and nothing is cached that could go stale.

/** Caddy's root.crt is one P-256 or RSA certificate, well under this (as the Mac app's host-trust.ts). */
const maxBytes = 16 * 1024;
const timeoutMs = 3000;
const pemBlock = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+?-----END CERTIFICATE-----/g;

/** `pin`: SHA-256 of the DER, base64url (the QR code's form); `fingerprint`: the same as `AB:CD:…`, for people. */
export type HostCa = { pem: string; pin: string; fingerprint: string };

/** One PEM certificate that is a CA, as root.crt holds it; undefined for anything else. */
export function hostCa(text: string): HostCa | undefined {
  if (text.length > maxBytes) return;
  const blocks = text.match(pemBlock) ?? [];
  if (blocks.length !== 1 || text.replace(pemBlock, '').trim()) return;
  try {
    const certificate = new X509Certificate(blocks[0]);
    if (!certificate.ca) return;
    return { pem: `${blocks[0].replace(/\r\n/g, '\n')}\n`, pin: createHash('sha256').update(certificate.raw).digest('base64url'),
      fingerprint: certificate.fingerprint256 };
  } catch { return; }
}

/**
 * The reader of the CA at `url`: undefined when the host has none of its own (no URL: the Mac's host, a plain HTTP
 * install); throws when Caddy does not answer with one (not running, an older Caddyfile without the listener).
 */
export function hostCaReader(url: URL | undefined): (() => Promise<HostCa>) | undefined {
  if (!url) return;
  return async () => {
    const reply = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    const text = reply.ok ? await reply.text() : '';
    const ca = hostCa(text);
    if (!ca) throw new Error(`no CA certificate at ${url.href} (HTTP ${reply.status})`);
    return ca;
  };
}
