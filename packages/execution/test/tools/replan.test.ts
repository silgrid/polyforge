import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Guard, Slots, runTools, ReplanReasonPrefix } from '@polyforge/execution';
import type { LaneHeader } from '@polyforge/contract';
import { commit, git, save, world } from './world.ts';

const header: LaneHeader = {format:1, lane:'custom', summary:'example', steps:[
  {id:'begin', run:'session', brief:'begin.md'}, {id:'check', run:'session', brief:'check.md'},
]};
const why = ReplanReasonPrefix + 'owner changed scope';
const butler = (wi: string) => ({kind:'butler', wi} as const);
function setup(t: Parameters<typeof world>[0]) {
  const closed: string[] = [];
  const state = { ready:false, lost:false, closeFails:false };
  const w = world(t, header, {
    async canReclaim() { return state.ready; },
    async progress(run, draft) {
      if (!draft) return;
      assert.equal(run.step, 'begin');
      assert.equal(run.status, 'needs_owner');
      closed.push(draft);
      if (state.closeFails) throw new Error('close interrupted');
    },
  });
  const claim = w.options.claim!;
  w.options.claim = async wi => {
    const original = await claim(wi);
    if (state.lost) throw new Error('claim interrupted');
    return { ...original, goal:state.ready ? 'new goal' : '', content:state.ready ? 'new body' : '' };
  };
  const read = (file: string) => readFileSync(join(w.dir, file),'utf8');
  const restart = async () => {
    const guard = new Guard({root:w.options.root, hub:w.options.hub, slots:new Slots({job:1,heavy:1,task:1}),
      stepTimeoutMs:5000, async stop() {}, pendingwrites:{async enqueue() {}}, bus:{publish(){}}, sessionMessages:() => [1]});
    const tools = runTools({...w.options, guard});
    await guard.recover();
    return {guard,tools};
  };
  const step = async (step: string) => {
    await w.tools.call(butler(w.wi),'/agent/start',{role: 'step', wi:w.wi,step});
    await w.tools.call(w.worker,'/step/handoff',{status:'done',body:'complete'});
  };
  const park = (reason = why) => w.tools.call(butler(w.wi),'/run/decide',{wi:w.wi,action:'park',why:reason,question:'Replan?',expect:w.guard.get(w.wi)});
  return {...w,state,closed,restart,read,step,park};
}

test('an explicit plan change rewinds a later step and retries the interrupted close before a fresh claim', async t => {
  const w = setup(t);
  const {wi} = w;
  await w.start();
  assert.equal(w.read('work-item.goal'), '');
  assert.equal(w.read('work-item.md'), '');
  await w.step('begin');
  await w.step('check');
  save(w.repo, 'work', 'committed'); const head = commit(w.repo);
  save(w.repo, 'work', 'dirty');
  w.state.closeFails = true;
  await assert.rejects(w.park(), /close interrupted/);
  const previous = w.guard.get(wi);
  assert.equal(previous.step, 'begin');
  assert.equal(previous.awaiting, null);
  assert.equal(w.guard.slots.snapshot().job, 0);
  const snapshot = w.read('run.json');
  w.state.closeFails = false;
  const {guard,tools} = await w.restart();
  assert.deepEqual(w.closed, [why,why]);
  assert.equal(w.read('run.json'), snapshot);
  assert.deepEqual(guard.get(wi), JSON.parse(snapshot));
  await assert.rejects(tools.resume(wi), /claim/);
  const start = () => tools.call(butler(wi),'/run/start',{wi});
  await assert.rejects(start(), /ready/);
  assert.equal(guard.slots.snapshot().job, 0);
  assert.equal(w.calls.filter(c=>c.startsWith('claim')).length,1);
  w.state.ready = true;
  const [run,again] = await Promise.all([start(),start()]);
  assert.deepEqual(again, run);
  assert.equal(w.calls.filter(c=>c.startsWith('claim')).length,2);
  assert.equal(run.status, 'active');
  assert.equal(run.step, 'begin');
  assert.ok(run.round > previous.round);
  assert.equal(run.seq, previous.seq+1);
  assert.equal(w.read('work-item.goal'),'new goal');
  assert.equal(w.read('work-item.md'),'new body');
  assert.equal(git(w.repo,'branch','--show-current'),'task');
  assert.equal(git(w.repo,'rev-parse','HEAD'),head);
  assert.equal(w.read('repos/r/work'),'dirty');
  const opened = await tools.call(butler(wi),'/agent/start',{role: 'step', wi,step:'begin',resume:true});
  assert.equal((opened as { session: string }).session, 's');
  assert.equal(guard.get(wi).session,'s');
  await guard.close();
});

test('recovery after an interrupted new claim never closes it with the previous reason', async t => {
  const w = setup(t);
  await w.start(); await w.step('begin'); await w.park();
  w.state.ready = true; w.state.lost = true;
  await assert.rejects(w.start(), /claim interrupted/);
  w.state.lost = false;
  const {guard} = await w.restart();
  assert.equal(guard.get(w.wi).status,'active');
  assert.deepEqual(w.closed,[why]);
  assert.equal((await w.restart()).guard.get(w.wi).status,'active');
  assert.deepEqual(w.closed,[why]);
});

test('operator pause and an ordinary park keep the step and do not request a draft', async t => {
  const w = setup(t);
  await w.start(); await w.step('check');
  await w.tools.pause(w.wi);
  assert.equal((await w.tools.resume(w.wi)).step,'check');
  await w.park('waiting for owner');
  assert.equal((await w.start()).awaiting,'owner');
  assert.equal(w.calls.filter(c=>c.startsWith('claim')).length,1);
  assert.deepEqual(w.closed,[]);
});

test('a step the butler starts while the owner pauses or cancels is stopped too', async t => {
  const w = setup(t);
  w.options.cancel = async () => {};
  await w.start();
  const begin = () => w.tools.call(butler(w.wi), '/agent/start', { role: 'step', wi: w.wi, step: 'begin' });
  // The butler, told the step ended, starts it again before the pause is recorded.
  const { stopAll } = w.guard;
  let quick = true;
  w.guard.stopAll = async (...args) => {
    const stopped = await stopAll.apply(w.guard, args);
    if (quick) { quick = false; await begin(); }
    return stopped;
  };
  await begin();
  const paused = await w.tools.pause(w.wi);
  assert.deepEqual([paused.status, paused.awaiting, paused.session], ['needs_owner', 'owner', undefined]);
  await w.tools.resume(w.wi);
  await begin();
  quick = true;
  assert.equal((await w.tools.cancel(w.wi)).status, 'fail');
  assert.equal(w.guard.get(w.wi).session, undefined);
});
