// carries: packages/workflow/src/model/header.ts, packages/workflow/src/service/installed.ts, packages/workflow/src/service/index.ts, packages/workflow/src/engine/snapshot.ts, packages/contract/src/lane.ts, skills/lane-authoring/SKILL.md
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { scriptOf, type LaneFiles } from '@polyforge/contract';
import { customWorkflowsDir, freezeHeader, readLaneDirectory, workflow } from '../index.ts';
import { laneCode, laneFiles, makeFactory, temp } from './write-lane.ts';

const md = (step: string, more = '') => `---\nformat: 1\nlane: weekly\nsummary: s\nsteps:\n  - {id: collect, ${step}}\n${more}---\n正文\n`;
const script = 'run: scripts/collect.ts, budget: 10m';
const good: LaneFiles = {
  'LANE.md': md(`${script}, interrupt: never, owes: [{handoff: count}]`),
  'scripts/collect.ts': "import { join } from 'node:path';\nimport type { Row } from 'somewhere';\nimport { label } from './lib/words.ts';\nexport default async () => ({ status: 'done', text: label(join('a', 'b')) });\n",
  'scripts/lib/words.ts': '// import x from "lodash"\nconst about = `\nimport y from "lodash"\n`\nexport const label = (word: string) => word + about\nexport const more = 1 // from "lodash"\nexport const shown = "import(\'lodash\'); import \'x\'"\n',
  'scripts/note.md': 'kept with the scripts',
};

async function setup(t: { after(fn: () => unknown): void }) {
  const root = await temp(t, 'script-'), custom = customWorkflowsDir(root);
  const { lanes } = workflow({ factory: await makeFactory(t), custom });
  const copy = async (files: LaneFiles) => {
    const { id } = await lanes.openCopy({ kind: 'new', name: 'weekly' });
    for (const [path, content] of Object.entries(files)) await lanes.writeCopy(id, { path, content });
    return id;
  };
  return { root, custom, lanes, copy };
}

async function put(dir: string, files: LaneFiles) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  }
}

test('a saved lane keeps every file under scripts, and a run started earlier keeps the old ones', async t => {
  const { root, lanes, copy } = await setup(t);
  const saved = await lanes.saveCopy(await copy({ ...good, 'notes.md': 'named by nothing' }));
  assert.deepEqual(saved.files, good);
  const started = await lanes.snapshot('weekly', join(root, 'run'));
  assert.equal(started.pin.hash, saved.hash);

  const edit = await lanes.openCopy({ kind: 'edit', name: 'weekly' });
  assert.equal(edit.files['scripts/note.md'], good['scripts/note.md']);
  await lanes.writeCopy(edit.id, { path: 'scripts/lib/words.ts', content: 'export const label = (word: string) => word.trim();\n' });
  const next = await lanes.saveCopy(edit.id);
  assert.notEqual(next.hash, saved.hash);
  assert.equal(next.files['scripts/note.md'], good['scripts/note.md']);
  assert.equal(await readFile(join(root, 'run', 'scripts/lib/words.ts'), 'utf8'), good['scripts/lib/words.ts']);
  assert.deepEqual((await lanes.read('weekly', started.pin)).files, good);
});

test('a lane without a script step loads with a plain file named scripts beside it', async t => {
  const { lanes, copy, custom } = await setup(t);
  const saved = await lanes.saveCopy(await copy(laneFiles('weekly')));
  await writeFile(join(custom, 'weekly', 'scripts'), 'a list');
  assert.equal((await lanes.read('weekly')).hash, saved.hash);
});

test('a lane without a script step leaves the files under scripts out, so its hash stays', async t => {
  const { lanes, copy, custom } = await setup(t);
  const plain = laneFiles('weekly');
  const saved = await lanes.saveCopy(await copy({ ...plain, 'scripts/a.ts': 'enum A { x }' }));
  assert.deepEqual(saved.files, plain);
  await put(join(custom, 'weekly'), { 'scripts/a.ts': 'enum A { x }' });
  assert.equal((await lanes.read('weekly')).hash, saved.hash);
});

const refused: [string, LaneFiles, RegExp][] = [
  ['no budget', { 'LANE.md': md('run: scripts/collect.ts') }, /collect\.budget/],
  ['a brief', { 'LANE.md': md(`${script}, brief: scripts/note.md`) }, /collect\.brief/],
  ['access', { 'LANE.md': md(`${script}, access: {network: open}`) }, /collect\.access/],
  ['hub', { 'LANE.md': md(`${script}, hub: {verbs: [file]}`) }, /collect\.hub/],
  ['another interrupt', { 'LANE.md': md(`${script}, interrupt: always`) }, /collect\.interrupt/],
  ['interrupt on a session', { 'LANE.md': md('run: session, brief: scripts/note.md, interrupt: never') }, /collect\.interrupt/],
  ['a path that leaves scripts', { 'LANE.md': md('run: scripts/../x.ts, budget: 1m') }, /scripts\/\.\.\/x\.ts/],
  ['a shell script', { 'LANE.md': md('run: scripts/x.sh, budget: 1m') }, /collect\.run/],
  ['the frozen spelling', { 'LANE.md': md("run: 'tool:script', budget: 1m") }, /collect\.run/],
  ['a script that is not there', { 'LANE.md': md('run: scripts/other.ts, budget: 1m') }, /collect\.run 缺少 scripts\/other\.ts/],
  ['an import from outside scripts', { 'scripts/lib/words.ts': "export { label } from '../../words.ts';" }, /scripts\/lib\/words\.ts 引用了 \.\.\/\.\.\/words\.ts/],
  ['an npm package', { 'scripts/lib/words.ts': "import * as all from 'lodash';\nexport const label = all;" }, /scripts\/lib\/words\.ts 引用了 lodash/],
  ['an import when called', { 'scripts/lib/words.ts': "export const label = () => import('lodash');" }, /scripts\/lib\/words\.ts 引用了 lodash/],
  ['an import without .ts', { 'scripts/collect.ts': "import './lib/words';\nexport default () => {};" }, /scripts\/collect\.ts 引用了 \.\/lib\/words/],
  ['an import of a missing file', { 'scripts/collect.ts': "import './gone.ts';\nexport default () => {};" }, /scripts\/collect\.ts 引用的 scripts\/gone\.ts 不存在/],
  ['broken syntax', { 'scripts/lib/words.ts': 'export const label = ;' }, /scripts\/lib\/words\.ts 写法不对/],
  ['an enum', { 'scripts/lib/words.ts': 'export enum label { a }' }, /scripts\/lib\/words\.ts 写法不对/],
];

for (const [name, change, message] of refused) {
  test(`${name}: refused by the edit page, by validation and when a run starts, naming the place`, async t => {
    const { root, custom, lanes, copy } = await setup(t), files = { ...good, ...change };
    const id = await copy(files);
    assert.match((await lanes.readCopy(id)).errors.join('\n'), message);
    await assert.rejects(lanes.saveCopy(id), (error: Error) => laneCode('lane-invalid')(error) && message.test(error.message));
    await put(join(custom, 'weekly'), files);
    await assert.rejects(readLaneDirectory(join(custom, 'weekly')), message);
    await assert.rejects(lanes.snapshot('weekly', join(root, 'run')), message);
  });
}

test('a frozen header names the script beside a tool every engine can replay', async t => {
  const { lanes, copy } = await setup(t);
  const { header } = await lanes.saveCopy(await copy(good));
  const frozen = freezeHeader(header);
  assert.deepEqual(frozen.steps, [{ ...header.steps[0], run: 'tool:script', script: 'scripts/collect.ts' }]);
  assert.deepEqual([...header.steps, ...frozen.steps].map(scriptOf), ['scripts/collect.ts', 'scripts/collect.ts']);
  const plain = { ...header, steps: [{ id: 'work', run: 'session' as const, brief: 'steps/work.md' }] };
  assert.deepEqual(freezeHeader(plain), plain);
});

test('the example of the authoring skill can be saved and validated', async t => {
  const { custom, lanes, copy } = await setup(t);
  const skill = await readFile(new URL('../../../skills/lane-authoring/SKILL.md', import.meta.url), 'utf8');
  const files = Object.fromEntries([...skill.matchAll(/^```\w+ weekly\/(\S+)\n([\s\S]*?)^```$/gm)].map(match => [match[1]!, match[2]!]));
  assert.deepEqual(Object.keys(files).sort(), ['LANE.md', 'scripts/collect.ts', 'scripts/lib/words.ts', 'steps/write.md', 'trial.yaml']);
  const saved = await lanes.saveCopy(await copy(files)), { 'trial.yaml': trial, ...kept } = files;
  assert.deepEqual([saved.files, saved.trial], [kept, trial]);
  assert.equal((await readLaneDirectory(join(custom, 'weekly'))).hash, saved.hash);
});
