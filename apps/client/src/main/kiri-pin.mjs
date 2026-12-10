// The Kiri runtime release a Mac package bundles (scripts/package-mac.mjs) and this Mac installs (kiri-runtime.ts).
export const KIRI_VERSION = '0.3.0';
export const KIRI_ARCHIVE = `Kiri-${KIRI_VERSION}-arm64.tar.gz`;
/**
 * The lowest host image level (base.json `level`, label ai.silgrid.polyforge.base.level: the image's stage 0 level)
 * this app runs its local host on (the app no longer carries the image, it downloads the channel's base/arm64). 5:
 * the app runs stage 0 as /opt/polyforge/bootstrap/bootloader, which only images of level 5 and above have
 * (workstation/boot/CONTRACT.md 附录 I). Below it the app asks to upgrade the image (host-base.ts). package-mac.mjs
 * records it in Resources/kiri/release.json for the release checks (verify-mac.py).
 */
export const MIN_BASE_LEVEL = 5;
