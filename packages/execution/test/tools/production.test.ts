import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configFile } from '@polyforge/settings';
import { workspaces } from '@polyforge/workspace';
import { Guard, Slots } from '../../src/guard/index.ts';
import { runTools } from '../../src/tools/index.ts';
import { productionSteps } from '../../src/step/index.ts';
import { FakeHub } from '../step/fixtures.ts';
import { plan } from '../../src/tools/plan.ts';
import { execFileSync } from 'node:child_process';

test('scoped commands get the exact base of the selected repository', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scoped-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const git = (...args: string[]) => execFileSync('git', ['-c','user.name=fixture','-c','user.email=x@example.invalid', ...args], { cwd:dir, encoding:'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(dir,'.polyforge'));
  await writeFile(join(dir, '.polyforge/verify-scope.conf'), 'stack=npm\nscoped_command=src/*|echo "$PF_CHANGE_BASE"\n');
  await writeFile(join(dir, 'package.json'), '{}');
  git('add', '.'); git('commit','-qm','base');
  const base = git('rev-parse','HEAD');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir,'src/a.ts'),'export {};');
  git('add', '.'); git('commit','-qm','change');
  const out = await plan([{name:'app',branch:'task',target:'main',dir,base}], dir, {tier:'light'});
  assert.ok(out.commands.some(c => c.argv[2] === `echo "${base}"`));
});

test('claim freezes children and recall once; wrap projects the checked-out facts and supplied records', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claim-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const hub = 'local', wi = 'w';
  const guard = new Guard({root, hub, slots: new Slots({job: 1, task: 1, heavy: 1}), stepTimeoutMs: 30000,
    bus: {publish() {}}, async message() {return undefined;}, async stop() {}, pendingwrites: {async enqueue() {}}});
  const client = new FakeHub();
  const child = { id: 'c', slug: 'p#1', status: 'done', attrs: {integration: {target: 'epic/2'}}, seq: 1, parent_id: wi };
  client.handler = ({path}) => {
    if (path.startsWith('/api/v1/memories/search?')) return '{"items":[{"id":"m","type":"experience","title":"x"}]}';
    if (path.startsWith('/api/v1/work-items?')) return JSON.stringify({items: [child]});
    return JSON.stringify({id: wi, project_id:'p', goal:'goal', labels: ['one'], slug: 'p#2'});
  };
  const project = 'p', lane = 'fixture';
  const pin = {source:'workspace' as const, name:lane, hash:'a'.repeat(64), version:0};
  const header = { format: 1 as const, summary: 'example', lane, branch:'epic/{seq}', steps: [{id:'work', run:'session' as const, brief:'work.md'}] };
  const config = configFile(join(root, 'config.toml'));
  const ws = workspaces(config);
  const policy = { record: ['only this project'], skip: [] };
  await config.update({ hub }, { server: 'https://fixture.invalid' }, config.read({ hub }));
  await config.update({ workspace: root }, { name: 'fixture', project: {
    p: { hub, memory_policy: policy }, other: { hub, memory_policy: { skip: ['unrelated'] } },
  } }, ws.read(root));
  const patches: Record<string,unknown>[] = [];
  const tools = runTools({root, hub, guard, stepServices:productionSteps({root, guard, hub:client.client, apiKey:()=>''}),
    async claim() {
      const { memory_policy } = ws.read(root).value!.project![project];
      return { project, lane, settings: { memory_policy }, repos: [], seq: 2 };
    },
    async snapshot() { return {header, pin, files:{}}; }, async pin() {},
    async attrs(_, patch) { patches.push(patch); } });
  const owner = {kind:'user' as const};
  await tools.call(owner, '/run/start', {wi});
  await ws.updateProject(root, project, { memory_policy: { skip: ['later'] } }, ws.read(root));
  await tools.call(owner, '/run/start', {wi});
  assert.equal(client.calls.filter(c=>c.path.includes('memories/search')).length, 1);
  const file = (name:string) => join(root, wi, name);
  assert.deepEqual(JSON.parse(await readFile(file('runtime-state/memory-policy.json'), 'utf8')), policy);
  assert.equal(JSON.parse(await readFile(file('runtime-state/recalled-memories.json'), 'utf8')).query, 'goal one');
  assert.deepEqual(JSON.parse(await readFile(file('runtime-state/children.json'), 'utf8')).children,
    [{id:'c', slug:'p#1', status:'done', landing:child.attrs.integration}]);
  await writeFile(file('artifacts/wrap.md'), 'summary');
  const {mkdir} = await import('node:fs/promises');
  await mkdir(file('artifacts/wrap'));
  const batch = {branch:'main', result:'red', new_red:true, closed_at:new Date().toISOString(), main:{r:'a'.repeat(40)}};
  const rehearsal = {branch:'main',result:'none',closed_at:batch.closed_at,repos:{}};
  await writeFile(file('artifacts/wrap/wrap.json'), JSON.stringify({ integration_batch: batch, rehearsal }));
  await tools.call(owner,'/run/wrap',{wi});
  assert.deepEqual(patches[0]?.integration_batch, batch);
  assert.deepEqual(patches[0]?.rehearsal, rehearsal);
  await writeFile(file('artifacts/wrap/wrap.json'), JSON.stringify({integration_batch:{...batch,result:'green'}}));
  await assert.rejects(tools.call(owner,'/run/wrap',{wi}), /green/);
  assert.equal(patches.length, 1);
});
