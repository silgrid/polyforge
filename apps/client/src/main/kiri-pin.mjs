// The Kiri runtime release a Mac package bundles (scripts/package-mac.mjs) and this Mac installs (kiri-runtime.ts).
export const KIRI_VERSION = '0.3.0';
export const KIRI_ARCHIVE = `Kiri-${KIRI_VERSION}-arm64.tar.gz`;
/**
 * The lowest host image base level (base.json `level`, label ai.silgrid.polyforge.base.level) this app runs its local
 * host on (MACSPLIT, dev.31: the app no longer carries the image, it downloads the channel's base/arm64). 1 because
 * every image released so far is level 1 and a level only grows (workstation/boot/CONTRACT.md 附录,「level 只增不减」);
 * raise it only when the app needs what a higher level adds. Below it the app asks to upgrade the image (host-base.ts).
 * package-mac.mjs records it in Resources/kiri/release.json for the release checks (verify-mac.py).
 */
export const MIN_BASE_LEVEL = 1;
