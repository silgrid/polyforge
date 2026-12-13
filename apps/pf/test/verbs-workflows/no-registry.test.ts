// no-registry.test.ts — `pf workflows` has no AIHub face: publish, clone, install, uninstall, delete and market are no
// subcommands, the listing takes no --public or --installs, show reads no <name>@v<N>, and none of them asks AIHub for
// anything. A host's lanes are its installed lanes and its workspaces' user lanes.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pf, startBench } from './bench.ts';

const T = { timeout: 60_000 };

test('the registry subcommands and flags are gone and pf asks AIHub nothing', T, async () => {
  const b = await startBench();
  try {
    for (const sub of ['publish', 'clone', 'install', 'uninstall', 'delete', 'market', 'check', 'diff', 'simulate']) {
      const r = await pf(b, ['workflows', sub, 'demo']);
      assert.notEqual(r.code, 0, `${sub}: ${r.stdout}`);
      assert.match(r.stderr, /workflows: unexpected arguments .* the subcommands are `list`, `validate` or `show`/, sub);
    }
    for (const flag of ['--public', '--installs']) {
      const r = await pf(b, ['workflows', flag]);
      assert.notEqual(r.code, 0, flag);
      assert.match(r.stderr, new RegExp(flag.slice(2)), flag);
    }
    const shown = await pf(b, ['workflows', 'show', 'demo@v1']);
    assert.notEqual(shown.code, 0);
    assert.doesNotMatch(shown.stderr, /public version/);
    const listed = await pf(b, ['workflows']);
    assert.equal(listed.code, 0, listed.stderr);
    const doc = JSON.parse(listed.stdout) as Record<string, unknown>;
    for (const gone of ['catalog', 'installed', 'registry_reason']) assert.equal(gone in doc, false, gone);
    assert.deepEqual(b.hub, []);
  } finally {
    await b.close();
  }
});
