// version.ts — the build version (polyforge#286 dev.29 C0; Go:
// internal/version Version/Commit set by -ldflags -X, and
// internal/polyforge/cli/verbs_version.go cmdVersion/versionJSON). bin/pf's
// build (scripts/build.mjs) defines __PF_VERSION__/__PF_COMMIT__; from
// source they are "dev" and "".

import { capabilities, version, versionJSON } from '@polyforge/host';
import type { Verb } from './command.ts';

export { capabilities, commit, contractRange, version, versionJSON } from '@polyforge/host';

/** `pf version` (verbs_version.go): NoConfigLoad, no flags, no face touched. */
export const versionVerb: Verb = {
  usage: 'pf [--json] version',
  setup() {},
  async run(cli, _fs, pos) {
    if (pos.length !== 0) throw new Error(`version: unexpected arguments [${pos.join(' ')}]`);
    cli.stdout.write((cli.json ? versionJSON() : version) + '\n');
  },
};
