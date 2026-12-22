import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Guard, Slots, type DecisionComment, type GuardOptions, type LaneSnapshot } from '../../src/guard/index.ts';

const [, , mode, scenario] = process.argv;
const lane: LaneSnapshot = { project: 'local', header: { lane: 'restart', steps: [
  { id: 'alpha', run: 'session' }, { id: 'beta', run: 'session' }, { id: 'gamma', run: 'session' },
  { id: 'sync', run: 'tool:sync' }, { id: 'merge', run: 'tool:merge' },
] } };
function cut(name: string) {
  if (mode !== 'crash' || name !== scenario) return;
  process.send!({ cut: name });
  // Stay on this exact stack until the parent terminates the worker.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000);
  throw new Error(`No kill at ${name}`);
}

function appendOnce(file: string, key: string, value: unknown) {
  const marker = `${file}-${key}`;
  if (existsSync(marker)) return;
  appendFileSync(file, JSON.stringify(value) + '\n');
  writeFileSync(marker, 'done');
}

const options: GuardOptions = {
  hub: 'fixture', root: 'runs', stepTimeoutMs: 60000,
  slots: new Slots({ job: 1, task: 1, heavy: 1 }),
  bus: { publish(_, kind, data) { appendFileSync('events', JSON.stringify({ kind, data }) + '\n'); } },
  sessionMessages: () => [1],
  stop: async (wi, session) => {
    process.send!({ stop: session });
    await once(process, 'message');
    appendFileSync('stops', `${wi}/${session}\n`);
  },
  pendingwrites: { enqueue: async (comment: DecisionComment) => {
    appendOnce('comments', `${comment.wi}-${comment.ledgerSeq}`, comment);
    cut('comment delivered');
  } },
  landing: {
    branch: () => 'main',
    client: {
      async acquireLease(kind, { request_id }) {
        const grant = { kind, request_id, key: 'repo/main', status: 'granted' };
        writeFileSync('grant', JSON.stringify(grant));
        cut('lease granted');
        return { ...grant, token: 'fixture' };
      },
      async lookupLease() { return JSON.parse(readFileSync('grant', 'utf8')); },
      async releaseLease(kind, { request_id }) {
        rmSync('grant');
        return { kind, request_id, key: 'repo/main', status: 'released' };
      },
      async renewLease() { return JSON.parse(readFileSync('grant', 'utf8')); },
    },
  },
  crashpoint(point, _, kind) {
    if (point === 'beforeMemberWrite') cut('member file before write');
    if (point === 'afterMemberWrite') cut('member file after write');
    if (kind === 'run.opened' && point === 'afterAppend') cut('opening ledger');
    if (kind === 'decision' && point === 'afterAppend') cut('decision ledger');
    if (kind === 'decision' && point === 'afterSnapshot') cut('decision snapshot');
    if (kind === 'step.started' && point === 'afterAppend') cut('promotion ledger');
  },
};
const guard = new Guard(options);
const wi = 'w';
await guard.recover();
const merge = async () => {
  await guard.apply(wi, { kind: 'tool.started', tool: 'merge' });
  appendOnce('landings', wi, { wi });
  cut('merge applied');
  await guard.apply(wi, { kind: 'tool.done', tool: 'merge' });
};
if (mode === 'crash') {
  await guard.open(wi, lane, { model: 'local' });
  if (scenario === 'live session') {
    await guard.apply(wi, { kind: 'step.started', step: 'alpha', session: 'child' });
    cut('live session');
  } else if (scenario === 'promotion ledger') {
    await guard.setWoken(wi, 'beta', { session: 'woken', model: 'local' });
    await guard.apply(wi, { kind: 'step.started', step: 'beta', session: 'woken', model: 'local' }, guard.get(wi));
  } else if (scenario === 'lease granted' || scenario === 'sync running') {
    await guard.apply(wi, { kind: 'tool.started', tool: 'sync' });
    await guard.landing.enter(wi, ['repo']);
    cut('sync running');
  } else if (scenario === 'merge applied') await merge();
  else await guard.apply(wi, { kind: 'decision', action: 'next', target: 'beta', why: 'ok' }, guard.get(wi));
  throw new Error(`Missed ${scenario}`);
}
if (mode === 'restart' && scenario === 'merge applied') await merge();
process.disconnect!();
