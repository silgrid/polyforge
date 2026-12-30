// carries: packages/workflow/src/engine/script-run.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ScriptInput } from '../src/engine/script-run.ts';
import { temp } from './write-lane.ts';

const entry = fileURLToPath(new URL('../src/engine/script-run.ts', import.meta.url));

async function play(t: { after(fn: () => unknown): void }, body: string, given: Partial<ScriptInput> = {}) {
  const dir = await temp(t, 'script-run-'), scripts = join(dir, 'lane', 'scripts'), result = join(dir, 'result.json');
  await mkdir(join(scripts, 'lib'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"type":"commonjs"}');
  await writeFile(join(scripts, 'main.ts'), body);
  await writeFile(join(scripts, 'lib', 'words.ts'), 'export const loud = (word: string): string => word.toUpperCase();');
  await writeFile(join(dir, 'launch.json'), JSON.stringify({
    scripts, script: join(scripts, 'main.ts'), result, input: { params: {}, dir, workspace: dir, ...given },
  }));
  const { status, stdout, stderr } = spawnSync(process.execPath, [entry, join(dir, 'launch.json')], { cwd: dir, encoding: 'utf8' });
  assert.equal(existsSync(`${result}.tmp`), false);
  return { dir, exit: status, log: stdout + stderr, result: existsSync(result) ? JSON.parse(await readFile(result, 'utf8')) : undefined };
}

test('a script gets its inputs, another file, a program and the log, and its result is written whole', async t => {
  const { dir, exit, log, result } = await play(t, `
    import { loud } from './lib/words.ts';
    export default async ({ params, dir, workspace, last, context, run, log }) => {
      const out = await run(process.execPath, ['-e', 'console.error("aside"); console.log(process.cwd())']);
      log('one', loud('two'));
      setInterval(() => {}, 1000);
      return { status: 'done', text: [params.since, dir === workspace, last.fields.count, context, process.cwd() === out.trim()].join(), fields: { count: 3, last: true } };
    };`, { params: { since: 'monday' }, last: { step: 'a', status: 'done', text: 't', fields: { count: '2' } }, context: 'again' });
  assert.deepEqual(result, { value: { status: 'done', text: 'monday,true,2,again,true', fields: { count: 3, last: true } } }, dir);
  assert.equal(exit, 0);
  assert.match(log, /aside/);
  assert.match(log, /one TWO/);
});

test('ask and fail are results of their own, and only done exits 0', async t => {
  for (const status of ['ask', 'fail']) {
    const { exit, result } = await play(t, `export default () => ({ status: '${status}', text: 'why' });`);
    assert.deepEqual([exit, result], [1, { value: { status, text: 'why' } }]);
  }
});

const failing: [string, string, RegExp][] = [
  ['a thrown error', "export default () => { throw new Error('no network'); };", /^no network$/],
  ['an error thrown after the function waits', "export default () => new Promise(() => setTimeout(() => { throw new Error('later'); }, 1));", /^later$/],
  ['a program that fails', "export default ({ run }) => run(process.execPath, ['-e', 'process.exit(3)']);", /没有成功：退出码 3$/],
  ['a program that is not there', "export default ({ run }) => run('no-such-program');", /no-such-program/],
  ['no function', 'export const other = 1;', /export default/],
];

for (const [name, body, message] of failing) {
  test(`${name} is a failure with its reason`, async t => {
    const { exit, log, result } = await play(t, body);
    assert.equal(exit, 1);
    assert.equal(result.value.status, 'fail');
    assert.match(result.value.text, message);
    assert.match(log, /Error/);
  });
}

test('a result that came first stays', async t => {
  const { result } = await play(t, `import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
    export default ({ dir }) => { writeFileSync(join(dir, 'result.json'), '{"cause":"stopped"}'); return { status: 'done', text: 'x' }; };`);
  assert.deepEqual(result, { cause: 'stopped' });
});

test('a script that exits by itself leaves no result', async t => {
  const { exit, result } = await play(t, 'export default () => process.exit(0);');
  assert.deepEqual([exit, result], [0, undefined]);
});
