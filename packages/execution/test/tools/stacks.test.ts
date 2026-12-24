import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plan } from '@polyforge/execution';
import { commit, save, world } from './world.ts';

const header: import('@polyforge/contract').LaneHeader = { format: 1, summary: 'Stack checks', lane: 'custom', steps: [{ id: 'work', run: 'session', brief: 'step.md' }] };
for (const { stack, files, change, expected } of [
  { stack: 'go', files: { 'go.mod': 'module test', 'lib/x.go': 'package lib', 'cli/x.go': 'package cli\nimport "test/lib"' }, change: 'lib/x.go', expected: 'GOWORK=off go test -count=1 ./cli ./lib' },
  { stack: 'python', files: { 'src.py': 'x=0', 'test_src.py': 'from src import x' }, change: 'src.py', expected: 'pytest test_src.py' },
  { stack: 'python', files: { 'src.py': 'x=0' }, change: 'src.py', expected: 'pytest' },
  { stack: 'rust', files: { 'src/lib.rs': 'mod calc;', 'src/calc.rs': '#[test]\nfn calc() {}' }, change: 'src/calc.rs', expected: 'cargo test --lib -- calc::' },
  { stack: 'rust', files: { 'src/lib.rs': 'mod calc;' }, change: 'src/lib.rs', expected: 'cargo test' },
]) test(`${stack} narrowing or full fallback: ${expected}`, async t => {
  const w = world(t, header);
  save(w.remote, '.polyforge/verify-scope.conf', `stack=${stack}`);
  for (const [name, value] of Object.entries(files)) save(w.remote, name, value!);
  commit(w.remote);
  const { lane } = await w.start();
  save(w.repo, change, String(files[change as keyof typeof files]) + '\n'); commit(w.repo);
  const result = await plan(lane.repos, w.dir, {});
  assert.equal(result.commands.at(-1)?.argv.at(-1), expected);
});

test('Dockerfile emits plain commands, not a host run or a cached volume', async t => {
  const w = world(t, header);
  const { lane } = await w.start();
  save(w.repo, '.polyforge/Dockerfile.verify', 'FROM scratch');
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=none\nfast_gate=echo check');
  commit(w.repo);
  const result = await plan(lane.repos, w.dir, { tier: 'fast' }, true, async () => undefined);
  assert.deepEqual(result.commands.map(c => c.argv.slice(0, 2)), [['docker', 'build'], ['docker', 'run']]);
});

test('audit surfaces are not removed by exclude, and an explicit audit off suppresses only audit', async t => {
  const w = world(t, header);
  const { lane } = await w.start();
  save(w.repo, '.polyforge/verify-scope.conf', 'stack=npm\nexclude=sub/*\nfast_gate=echo fast\nfull_command=echo full');
  save(w.repo, 'sub/package-lock.json', '{}'); commit(w.repo);
  assert.match((await plan(lane.repos, w.dir, { tier: 'full' })).commands.at(-1)!.argv[2], /audit-deps --npm 'sub'/);
  assert.equal((await plan(lane.repos, w.dir, { tier: 'full' }, false)).commands.length, 2);
});
