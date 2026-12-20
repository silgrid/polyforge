import { X509Certificate } from 'node:crypto';

/** The year-month an X.509 certificate expires, as `YYYY-MM`; undefined when the certificate cannot be read. */
export function certExpiryMonth(certificate: X509Certificate | string): string | undefined {
  try {
    const date = new Date(typeof certificate === 'string' ? new X509Certificate(certificate).validTo : certificate.validTo);
    return Number.isNaN(date.getTime()) ? undefined
      : `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
  } catch { return undefined; }
}

/** The certificate's expiry month as the host views carry it. */
export function certExpiry(certificate: X509Certificate | string): { validTo: string } | undefined {
  const validTo = certExpiryMonth(certificate);
  return validTo === undefined ? undefined : { validTo };
}
