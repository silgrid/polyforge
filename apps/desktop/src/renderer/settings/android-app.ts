// The SHA-256 is there to compare with what the installer or `apksigner verify --print-certs` prints. `certificateSha256` is
// null, and the page says the app is not released, until the first APK is signed with the release keystore; it never
// changes after that: Android only upgrades an app signed by the same certificate.
import { androidDownloadUrl } from '../../shared/client-app-bridge.ts';

export const androidApp: { downloadUrl: string; certificateSha256: string | null } = {
  downloadUrl: androidDownloadUrl,
  certificateSha256: null,
};

/** `AB:CD:…` as apksigner and Android's installer print it. */
export function fingerprintText(hex: string): string {
  return hex.replace(/:/g, '').toUpperCase().match(/../g)?.join(':') ?? '';
}
