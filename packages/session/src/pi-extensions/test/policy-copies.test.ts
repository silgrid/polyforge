// The policy extension's two generated files (polyforge#286 dev.31 AUTH-PI): pi loads the extension from the station's
// own pi-extensions/ directory, where neither pf-engine nor harness can be imported, so the one command segmenter
// (the step guard's rules.ts) and the one matcher (harness/access/match.ts) are committed next to it as byte copies.
// A change to either source turns this red until its copy is refreshed (cp <source> <copy>); there is no second
// segmenter or matcher to keep in step by hand.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const repo = new URL('../../../../../', import.meta.url);
const copies: [copy: string, source: string][] = [
  ['packages/session/src/pi-extensions/policy/guard-rules.ts', 'packages/session/stepagentassets/extensions/guard/rules.ts'],
  ['packages/session/src/pi-extensions/policy/match.ts', 'packages/session/src/access/match.ts'],
];

for (const [copy, source] of copies) {
  test(`${copy} is ${source} byte for byte`, { timeout: 10_000 }, () => {
    const want = readFileSync(new URL(source, repo));
    assert.ok(readFileSync(new URL(copy, repo)).equals(want), `refresh it: cp ${source} ${copy}`);
  });
}
