// carries: packages/workflow/src/engine/{butler-session,run,runs,speak}.ts, packages/execution/src/station/{answers,projects,ticket-mail}.ts, packages/session/src/service/{pages,turns}.ts, apps/station/src/event-stream.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventually } from '../../../../test/fixtures/teardown.ts';
import { owner } from '../../src/services.ts';
import { decide, T, world, type World } from './run-world.ts';

const quiet = () => new Promise(resolve => setTimeout(resolve, 600));
const kinds: Record<string, { open(w: World, opener: string): Promise<string>; stop(w: World, opener: string, wi: string): Promise<unknown>; goOn(w: World, opener: string, wi: string): Promise<unknown> }> = {
  run: {
    async open(w: World, opener: string) { await w.ok(opener, 'workflow', 'start', 'note'); return 'run_1'; },
    stop: (w: World, opener: string, wi: string) => w.ok(opener, 'workflow', 'stop', wi),
    goOn: (w: World, opener: string, wi: string) => w.ok(opener, 'workflow', 'continue', wi),
  },
  ticket: {
    async open(w: World, opener: string) { const wi = w.ticket(); await w.ok(opener, 'submit', wi, '--allow-no-acceptance'); return wi; },
    stop: (w: World, _: string, wi: string) => w.hub.pause(wi),
    goOn: (w: World, _: string, wi: string) => w.hub.resumePaused(wi),
  },
  'ticket paused by an older host': {
    async open(w: World, opener: string) { return kinds.ticket!.open(w, opener); },
    stop: (w: World, _: string, wi: string) => w.hub.guard.apply(wi, { kind: 'decision', action: 'park', why: 'owner 暂停' }, w.hub.guard.get(wi)),
    goOn: (w: World, _: string, wi: string) => w.hub.resumePaused(wi),
  },
};
const row = (w: World, wi: string) => (wi === 'run_1' ? w.runs.rows.get(wi) : w.hub.projects.rowFor('note', wi))!;

for (const [kind, { open, stop, goOn }] of Object.entries(kinds)) for (const restarts of [false, true]) {
  test(`a ${kind} that stands still hears no letter until it goes on${restarts ? ', a restart in between' : ''}`, T, async t => {
    const w = await world(t), opener = await w.session(), wi = await open(w, opener);
    await w.turn(wi, 'run.opened', async () => {});
    const own = row(w, wi).view().sessionId!, executor = w.cell(wi).guard.members(wi).butler;
    const letters = () => w.heard(own).filter(prompt => prompt.includes('停着时的信')).length;
    await stop(w, opener, wi);
    if (restarts) { await w.restart(); await w.services.sessions.resume(owner, { id: opener }); }
    await w.ok(opener, 'msg', 'send', '--to', `agent:${executor}@localhost`, '--text', '停着时的信');
    await quiet();
    assert.equal(letters(), 0);
    await goOn(w, opener, wi);
    await eventually(() => assert.equal(letters(), 1));
    await quiet();
    assert.equal(letters(), 1);
  });
}
