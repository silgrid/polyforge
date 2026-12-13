import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pf, startBench } from './bench.ts';

test('workspace headers shadow factory steps; show preserves access and its absence', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const ws = join(b.dir, 'project');
  const local = join(ws, '.polyforge', 'workflows', 'demo');
  const factory = join(b.root, 'demo');
  for (const dir of [local, factory]) {
    mkdirSync(dir, { recursive: true });
    const steps = dir === local ? [{ id: 'a', run: 'session', brief: 'brief.md', access: { network: 'open' } }, { id: 'b', run: 'tool:sync' }] : [{ id: 'other', run: 'tool:sync' }];
    writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: demo\nsummary: example\nsteps: ${JSON.stringify(steps)}\n---\n`);
    writeFileSync(join(dir, 'brief.md'), 'ok');
  }
  const cfg = join(b.dir, 'host.toml');
  writeFileSync(cfg, `[hub.default]\nserver = "http://hub.invalid:1"\n[workspace."${ws}"]\nname = "Demo"\n[workspace."${ws}".project.demo]\nhub = "default"\n`, { mode: 0o600 });
  const show = await pf(b, ['--config', cfg, 'workflows', 'show', 'demo', '--cwd', ws]);
  assert.equal(show.code, 0, show.stderr);
  const { header, pin } = JSON.parse(show.stdout);
  assert.equal(pin.source, 'workspace');
  assert.deepEqual(header.steps[0].access, { network: 'open' });
  assert.ok(!('access' in header.steps[1]));
  const listed = await pf(b, ['--config', cfg, 'workflows', 'list', '--cwd', ws]);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).lanes.map((l: {header: unknown}) => l.header), [header]);
  const checked = await pf(b, ['workflows', 'validate', local]);
  assert.equal(checked.code, 0, checked.stderr);
});
