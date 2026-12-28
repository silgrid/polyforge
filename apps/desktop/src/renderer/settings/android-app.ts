// Never changes once set: Android only upgrades an app signed by the same certificate.
import type { AndroidAppRelease } from '@polyforge/ui/host';
import { androidDownloadUrl } from '../../shared/client-app-bridge.ts';

export const androidApp: AndroidAppRelease = {
  downloadUrl: androidDownloadUrl,
  certificateSha256: null,
};
