// envelope.ts — the CLI's --json refusal envelope and exit codes
// (polyforge#286 dev.29 A0; Go: internal/polyforge/cli/cli.go renderError and
// exitCode, internal/common/api/errors.go Error.HTTPStatus). Under --json a
// typed refusal is one line on stderr — api.Error json.Marshal'd
// ({"code","detail"?,"extra"?}) — instead of the human "pf: CODE: detail".

import * as api from './gen/api.ts';
import { marshal } from './gojson.ts';

/** The stderr line `pf --json` prints for a typed refusal (newline included). */
export function envelopeLine(e: api.Error): string {
  return marshal(api.Error, e) + '\n';
}
