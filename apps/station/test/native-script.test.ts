// carries: apps/station/bundle/{package,build-station}.mjs, packages/workflow/src/engine/{script,script-run}.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { eventually } from '../../../test/fixtures/teardown.ts';
import { call, nativeHost } from './fixtures/native-host.ts';

const files = { 'LANE.md': `---
lane: note
format: 1
summary: 数一数，再等着
done: [{handoff: count}]
steps:
  - {id: count, run: scripts/count.ts, budget: 1m, owes: [{handoff: count}]}
  - {id: wait, run: scripts/wait.ts, budget: 10m}
---
先数，再等。
`,
  'scripts/lib/words.ts': 'export const label = (count: number): string => `${count} 条`;\n',
  'scripts/count.ts': "import { label } from './lib/words.ts';\nexport default () => ({ status: 'done', text: label(3), fields: { count: 3 } });\n",
  'scripts/wait.ts': `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
export default ({ dir }) => new Promise(() => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'artifacts', 'pids'), process.pid + ' ' + child.pid);
  setInterval(() => {}, 1000);
});
` };

test('an installed host runs a script of two files, and ends what is left of one after a crash', { timeout: 180_000 }, async t => {
  const { home, ws, release, socket, start } = await nativeHost(t, false), custom = join(home, '.local/share/polyforge/custom-workflows/note');
  await mkdir(join(custom, 'scripts/lib'), { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(custom, path), text);
  const post = async (path: string, body: object) => {
    const res = await call(socket, path, 'POST', JSON.stringify(body));
    assert.equal(res.status, 200, `${path}: ${res.body}`);
    return JSON.parse(res.body);
  };
  const wi = 'run_1', dir = join(ws, 'capsules', wi);
  const last = async () => JSON.parse((await readFile(join(dir, 'ledger.jsonl'), 'utf8')).trim().split('\n').at(-1)!).change;
  const begin = (step: string) => post('/agent/start', { role: 'step', wi, step });
  let end = await start();
  await post('/workflow/start', { name: 'note', cwd: ws });
  await begin('count');
  await eventually(async () => assert.equal((await last()).kind, 'tool.done'));
  const { status, text, fields } = (await last()).result;
  assert.deepEqual([status, text, fields.count], ['done', '3 条', '3']);
  assert.ok(existsSync(join(release, 'station/engine/script-run.ts')));

  await begin('wait');
  await eventually(() => assert.ok(existsSync(join(dir, 'artifacts/pids'))));
  const pids = (await readFile(join(dir, 'artifacts/pids'), 'utf8')).split(' ');
  await end('SIGKILL');
  end = await start();
  await eventually(async () => assert.deepEqual(await last(), { kind: 'tool.done', tool: 'script', cause: 'station_restart' }));
  assert.deepEqual(pids.filter(pid => /^[^Z]/.test(spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).stdout)), []);
  await end();
});
