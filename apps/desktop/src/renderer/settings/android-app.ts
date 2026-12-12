// The Android app's download entry and its signing certificate (plan-android §7), shown in 设置 → 对外访问 → 手机 and on
// /app/pair. The first install comes over the dev channel, so the page shows the certificate's SHA-256 to compare with
// what the installer or `apksigner verify --print-certs` prints. The release keystore does not exist yet (the owner
// creates it offline, A12): until then `certificateSha256` is null and the page says the app is not released. Set it
// with the first signed APK; it never changes after that (Android only upgrades an app signed by the same certificate).
import { androidDownloadUrl } from '../../shared/client-app-bridge.ts';

export const androidApp: { downloadUrl: string; certificateSha256: string | null } = {
  downloadUrl: androidDownloadUrl,
  certificateSha256: null,
};

/** `AB:CD:…` as apksigner and Android's installer print it, from 64 hex digits (any case, colons optional). */
export function fingerprintText(hex: string): string {
  return hex.replace(/:/g, '').toUpperCase().match(/../g)?.join(':') ?? '';
}
