// The SHA-256 is there to compare with what the installer or `apksigner verify --print-certs` prints. `certificateSha256` is
// null, and the page says the app is not released, until the first APK is signed with the release keystore; it never
// changes after that: Android only upgrades an app signed by the same certificate.
import type { AndroidAppRelease } from '@polyforge/ui/host';
import { androidDownloadUrl } from '../../shared/client-app-bridge.ts';

export const androidApp: AndroidAppRelease = {
  downloadUrl: androidDownloadUrl,
  certificateSha256: null,
};
