import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pf, startBench } from './bench.ts';

const lane = (dir: string, name: string, summary: string, steps: unknown[]) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: ${summary}\nsteps: ${JSON.stringify(steps)}\n---\n`);
  writeFileSync(join(dir, 'brief.md'), 'ok');
};

test('list, show and validate answer the host\'s one lane set in every directory; a workspace\'s old lane directory is not read', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const [ws, plain] = [join(b.dir, 'project'), join(b.dir, 'plain')];
  mkdirSync(plain);
  lane(join(b.root, 'shipped'), 'shipped', 'built-in', [{ id: 'other', run: 'tool:sync' }]);
  lane(join(b.custom, 'demo'), 'demo', 'custom', [{ id: 'a', run: 'session', brief: 'brief.md', access: { network: 'open' } }, { id: 'b', run: 'tool:sync' }]);
  lane(join(ws, '.polyforge', 'workflows', 'old'), 'old', 'left behind', [{ id: 'x', run: 'tool:sync' }]);
  const cfg = join(b.dir, 'host.toml');
  writeFileSync(cfg, `[hub.default]\nserver = "http://hub.invalid:1"\n[workspace."${ws}"]\nname = "Demo"\n[workspace."${ws}".project.demo]\nhub = "default"\n`, { mode: 0o600 });
  const everywhere = async (...args: string[]) => {
    const [mapped, unmapped] = [await pf(b, ['--config', cfg, ...args], { cwd: ws }), await pf(b, ['--config', cfg, ...args], { cwd: plain })];
    assert.deepEqual(mapped, unmapped);
    return mapped;
  };
  const show = await everywhere('workflows', 'show', 'demo');
  assert.equal(show.code, 0, show.stderr);
  const { header, pin } = JSON.parse(show.stdout);
  assert.equal(pin.source, 'workspace');
  assert.deepEqual(header.steps[0].access, { network: 'open' });
  assert.ok(!('access' in header.steps[1]));
  const listed = JSON.parse((await everywhere('workflows', 'list')).stdout);
  assert.deepEqual(Object.keys(listed), ['format', 'custom_dir', 'lanes']);
  assert.equal(listed.custom_dir, b.custom);
  assert.deepEqual(listed.lanes.map((l: { name: string; source: string; dir: string }) => [l.name, l.source, l.dir]),
    [['demo', 'workspace', join(b.custom, 'demo')], ['shipped', 'factory', join(b.root, 'shipped')]]);
  assert.deepEqual(listed.lanes[0].header, header);
  const checked = await everywhere('--json', 'workflows', 'validate');
  assert.equal(checked.code, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).lanes.map((l: { name: string }) => l.name), ['demo', 'shipped']);
  const missing = await everywhere('workflows', 'show', 'old');
  assert.deepEqual([missing.code, missing.stderr], [1, 'pf: lane old is not on this host\n']);
  for (const args of [['validate', '--workspace', ws], ['list', '--cwd', ws], ['show', 'demo', '--cwd', ws]]) {
    const refused = await pf(b, ['workflows', ...args]);
    assert.deepEqual([refused.code, refused.stdout, refused.stderr], [1, '', `pf: workflows: ${args.at(-2)}: pf workflows takes no flags (see \`pf help workflows\`)\n`]);
  }
});

test('a custom lane with the name of a built-in one is the one shown, and validate notes it', async t => {
  const b = await startBench();
  t.after(() => b.close());
  lane(join(b.root, 'demo'), 'demo', 'built-in', [{ id: 'x', run: 'tool:sync' }]);
  lane(join(b.custom, 'demo'), 'demo', 'custom', [{ id: 'x', run: 'tool:sync' }]);
  assert.equal(JSON.parse((await pf(b, ['workflows', 'show', 'demo'])).stdout).header.summary, 'custom');
  const json = await pf(b, ['--json', 'workflows', 'validate']);
  assert.equal(json.code, 0, json.stderr);
  const note = 'a built-in lane is also named demo; this custom one is used until it is renamed';
  assert.deepEqual(JSON.parse(json.stdout).lanes, [{ name: 'demo', dir: join(b.custom, 'demo'), errors: [], ok: true, note }]);
  assert.equal((await pf(b, ['workflows', 'validate'])).stdout, `ok    demo  ${join(b.custom, 'demo')}\n      note: ${note}\n`);
});

test('validate reads an edit copy by its LANE.md header name and resolves _shared from the custom lanes directory', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const draft = join(b.custom, '_drafts', 'wf_0123456789abcdef');
  mkdirSync(join(draft, 'steps'), { recursive: true }); mkdirSync(join(b.custom, '_shared', 'steps'), { recursive: true });
  writeFileSync(join(b.custom, '_shared', 'steps', 'sync.md'), 'shared brief');
  writeFileSync(join(draft, 'steps', 'work.md'), 'draft brief');
  writeFileSync(join(draft, 'LANE.md'), '---\nformat: 1\nlane: draft-lane\nsummary: draft\nsteps:\n  - {id: work, run: session, brief: steps/work.md}\n  - {id: sync, run: tool:sync, brief: _shared/steps/sync.md}\n---\ndraft body\n');
  const checked = await pf(b, ['--json', 'workflows', 'validate', draft]);
  const report = JSON.parse(checked.stdout);
  assert.deepEqual([checked.code, report.ok, report.lanes[0].name, report.lanes[0].errors], [0, true, 'draft-lane', []]);
  writeFileSync(join(draft, 'LANE.md'), '---\nformat: 1\nlane: draft-lane\nsummary: broken\nsteps: []\n---\n');
  const broken = await pf(b, ['--json', 'workflows', 'validate', draft]);
  assert.deepEqual([broken.code, JSON.parse(broken.stdout).lanes[0].ok], [1, false]);
});
