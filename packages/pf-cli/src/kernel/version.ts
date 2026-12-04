// version.ts — the build version (polyforge#286 dev.29 C0; Go:
// internal/version Version/Commit set by -ldflags -X, and
// internal/polyforge/cli/verbs_version.go versionJSON). bin/pf's build
// (scripts/build.mjs) defines __PF_VERSION__/__PF_COMMIT__; from source
// they are "dev" and "".

/** The build version string ("dev" when not stamped). */
export const version: string = 'dev';
/** The source commit of a development-channel build ("" on a release build). */
export const commit: string = '';
/** protocol.Capabilities: the capability list `pf --json version` reports. */
export const capabilities: readonly string[] = [];

/** verbs_version.go versionJSON: {"version","commit"?,"capabilities"} (no newline). */
export function versionJSON(): string {
  throw new Error('unimplemented: versionJSON');
}
