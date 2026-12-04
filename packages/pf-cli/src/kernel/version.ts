// version.ts — the build version (polyforge#286 dev.29 C0; Go:
// internal/version Version/Commit set by -ldflags -X, and
// internal/polyforge/cli/verbs_version.go cmdVersion/versionJSON). bin/pf's
// build (scripts/build.mjs) defines __PF_VERSION__/__PF_COMMIT__; from
// source they are "dev" and "".

import { marshal, go } from '@polyforge/pf-core/contract';
import type { Verb } from './command.ts';

declare const __PF_VERSION__: string | undefined;
declare const __PF_COMMIT__: string | undefined;

/** The build version string ("dev" when not stamped). */
export const version: string = typeof __PF_VERSION__ === 'string' && __PF_VERSION__ !== '' ? __PF_VERSION__ : 'dev';
/** The source commit of a development-channel build ("" on a release build). */
export const commit: string = typeof __PF_COMMIT__ === 'string' ? __PF_COMMIT__ : '';
/** protocol.Capabilities (internal/common/protocol/protocol.go:172): the capability list `pf --json version` reports. */
export const capabilities: readonly string[] = ['cells-v1', 'config-host-cell-v1', 'cell-lifecycle-v1', 'cell-migration-v1', 'cell-rotate-key-v1'];

const VersionLine = go.struct<{ version: string; commit?: string; capabilities: readonly string[] | null }>('cli.versionLine', () => [
  go.field('version', go.string),
  go.field('commit', go.string, 'omitempty'),
  go.field('capabilities', go.slice(go.string)),
]);

/** verbs_version.go versionJSON: {"version","commit"?,"capabilities"} (no newline). */
export function versionJSON(): string {
  return marshal(VersionLine, { version, commit, capabilities: [...capabilities] });
}

/** `pf version` (verbs_version.go): NoConfigLoad, no flags, no face touched. */
export const versionVerb: Verb = {
  usage: 'pf [--json] version',
  setup() {},
  async run(cli, _fs, pos) {
    if (pos.length !== 0) throw new Error(`version: unexpected arguments [${pos.join(' ')}]`);
    cli.stdout.write((cli.json ? versionJSON() : version) + '\n');
  },
};
