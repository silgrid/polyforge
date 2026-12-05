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

/** api.Error.HTTPStatus: the code's numeric suffix when it is 400–599, else 500. */
export function httpStatusOf(code: string): number {
  if (code.length < 4 || code[code.length - 4] !== '-') return 500;
  const digits = code.slice(-3);
  if (!/^[0-9]{3}$/.test(digits)) return 500;
  const n = Number(digits);
  return n < 400 || n > 599 ? 500 : n;
}

/** The CLI's exit code for a typed refusal: 2 for a 5xx code, else 1. */
export function exitCodeOf(code: string): 1 | 2 {
  return httpStatusOf(code) >= 500 ? 2 : 1;
}
