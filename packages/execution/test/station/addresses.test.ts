import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { canonicalAgentAddress } from '@polyforge/contract';
import { TokenRegistry } from '@polyforge/identity';
import { Guard, Slots, memberIndex, type LaneSnapshot, type LedgerEntry, type Members, type Run } from '../../src/guard/index.ts';
import { butlerPass, mintStepToken, stepDispatch } from '../../src/station/connect.ts';
import { directoryExecution, directoryMembers, memberMailboxPort } from '../../src/station/members.ts';
import { cleanupEndedTicket } from '../../src/station/progress.ts';
import { ticketAddressBook } from '../../src/addressbook.ts';

const fixedA = '0faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedB = '1faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedC = '2faf1898-ea66-41bb-8a09-6fa48381bdee';
const fixedButler = '3faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesA = '4faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesB = '5faf1898-ea66-41bb-8a09-6fa48381bdee';
const sesB2 = '6faf1898-ea66-41bb-8a09-6fa48381bdee';
const butlerSes = '7faf1898-ea66-41bb-8a09-6fa48381bdee';
const butlerSes2 = '8faf1898-ea66-41bb-8a09-6fa48381bdee';

const lane: LaneSnapshot = { project: 'demo', header: { lane: 'alpha-lane', steps: [
  { id: 'alpha', run: 'session', brief: 'alpha.md' },
  { id: 'beta', run: 'session', brief: 'beta.md' },
  { id: 'gamma', run: 'session', brief: 'gamma.md' },
] } };

function makeGuard(root: string) {
  return new Guard({
    root, hub: 'red', stepTimeoutMs: 60_000,
    slots: new Slots({ job: 1, task: 1, heavy: 1 }),
    stop: async () => {},
    pendingwrites: { enqueue: async () => {} },
    bus: { publish() {} },
  });
}

test('member mailbox port maps fixed step and butler addresses to current, woken and takeover sessions', () => {
  let members: Members = { agents: { alpha: fixedA, beta: fixedB, gamma: fixedC }, butler: fixedButler,
    woken: { beta: { session: sesB, seq: 1, at: '2026-01-01T00:00:00Z', live: true } } };
  let run = { wi: 'w', lane, step: 'alpha', session: sesA, status: 'active', awaiting: 'session', round: 2, seq: 2, rework: 0, settings: {} };
  let butler = butlerSes;
  const ledger: LedgerEntry[] = [['alpha', sesA], ['beta', sesB2]].map(([step, session], n) =>
    ({ seq: n + 1, at: '2026-01-01T00:00:00Z', change: { kind: 'step.started', step: step!, session: session! } }));
  const index = () => memberIndex([run as never], () => members, () => ledger);
  const port = memberMailboxPort({
    ofSession: session => index().sessions.get(session),
    ofFixed: id => index().fixed.get(id),
    butlerSession: () => butler,
    logicalButler: project => `butler:red/${project}`,
  });
  assert.equal(port.fixedStep!(sesA), `session:${fixedA}`);
  assert.equal(port.fixedStep!(sesB), `session:${fixedB}`);
  assert.equal(port.fixedStep!('unknown'), undefined);
  assert.deepEqual(port.resolve!(`session:${fixedA}`), { kind: 'step', wi: 'w', session: `session:${sesA}` });
  assert.deepEqual(port.resolve!(`session:${fixedB}`), { kind: 'step', wi: 'w', session: `session:${sesB}` });
  assert.deepEqual(port.resolve!(`session:${fixedC}`), { kind: 'step', wi: 'w', session: undefined });
  assert.deepEqual(port.resolve!(`session:${fixedButler}`), { kind: 'butler', wi: 'w', target: `session:${butlerSes}` });
  butler = butlerSes2;
  const movedButler = port.resolve!(`session:${fixedButler}`);
  assert.equal(movedButler?.kind === 'butler' && movedButler.target, `session:${butlerSes2}`);
  run = { ...run, step: 'beta', session: sesB2, round: 4 };
  members = { ...members, woken: {} };
  assert.equal(port.fixedStep!(sesB2), `session:${fixedB}`);
  const reworked = port.resolve!(`session:${fixedB}`);
  assert.deepEqual(reworked, { kind: 'step', wi: 'w', session: `session:${sesB2}` });
  assert.equal(reworked?.kind === 'step' && reworked.session, `session:${sesB2}`);
  run = { ...run, step: '', session: undefined as unknown as string, status: 'active' };
  assert.equal(port.fixedStep!(sesA), `session:${fixedA}`);
  assert.equal(port.fixedStep!(sesB2), `session:${fixedB}`);
  run = { ...run, step: 'beta', session: sesB2 };
  members = { agents: { alpha: fixedC, beta: fixedB }, butler: fixedButler, woken: {} };
  assert.equal(port.resolve!(`session:${fixedA}`), undefined);
  assert.deepEqual(port.resolve!(`session:${fixedC}`), { kind: 'step', wi: 'w', session: undefined });
  assert.deepEqual(port.resolve!(`session:${fixedB}`), { kind: 'step', wi: 'w', session: `session:${sesB2}` });
  run = { ...run, status: 'done' };
  assert.deepEqual(port.resolve!(`session:${fixedButler}`), { kind: 'butler', wi: 'w' }, 'an ended ticket has no butler to reach');
});

test('directory members carry every agent, ticket butler and woken session from the member file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'exec-addresses-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = makeGuard(root);
  await guard.open('w', lane, {});
  await guard.setWoken('w', 'beta', { session: sesB, model: 'test-model' });
  const members = guard.members('w');
  assert.deepEqual(Object.keys(members.agents).sort(), ['alpha', 'beta', 'gamma']);
  assert.ok(members.butler);
  const entry = directoryMembers(members);
  assert.deepEqual(entry?.agents, members.agents);
  assert.equal(entry?.butler, members.butler);
  assert.deepEqual(entry?.woken, { beta: { session: sesB, live: true } });
  assert.equal(directoryMembers({ agents: {}, butler: '', woken: {} }), undefined);
});

test('the ticket butler opening booking lists every member step and the butler fixed address with brief duties', async t => {
  const root = mkdtempSync(join(tmpdir(), 'exec-address-book-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = makeGuard(root);
  await guard.open('w', lane, {});
  const laneDir = join(root, 'w', 'lane');
  mkdirSync(laneDir, { recursive: true });
  writeFileSync(join(laneDir, 'alpha.md'), '# Review：独立判断，不改实现\n\nBody.\n');
  writeFileSync(join(laneDir, 'beta.md'), 'No heading here.\n');
  const members = guard.members('w');
  const book = ticketAddressBook(guard, root, 'w');
  for (const line of [
    '## 地址簿',
    '| 成员 | 地址 | 职责 |',
    `| alpha | ${canonicalAgentAddress(members.agents.alpha!)} | Review：独立判断，不改实现 |`,
    `| beta | ${canonicalAgentAddress(members.agents.beta!)} | beta |`,
    `| gamma | ${canonicalAgentAddress(members.agents.gamma!)} | gamma |`,
    `| butler | ${canonicalAgentAddress(members.butler)} | 启动智能体 |`,
  ]) assert.ok(book.includes(line), `missing line: ${line}\n${book}`);
  assert.ok(book.indexOf('| alpha |') < book.indexOf('| beta |'));
  assert.ok(book.indexOf('| gamma |') < book.indexOf('| butler |'));
});

test('directoryExecution carries the member file and cleanupEndedTicket expires only ended runs', async () => {
  const members: Members = { agents: { alpha: fixedA, beta: fixedB }, butler: fixedButler, woken: {} };
  const run: Run = { wi: 'w', lane, status: 'done', step: 'alpha', round: 2, session: sesA, awaiting: null, seq: 2, rework: 0, settings: {} };
  const entry = directoryExecution(run, 'red', '/w', members);
  assert.equal(entry.cell, 'red');
  assert.equal(entry.workspace, '/w');
  assert.deepEqual(entry.members, { agents: members.agents, butler: fixedButler, woken: {} });
  const calls: [string, string][] = [];
  const mailbox = { async expireTicket(scope: { project?: string }, wi: string) { calls.push([scope.project ?? '', wi]); } } as never;
  const log = () => {};
  cleanupEndedTicket(mailbox, 'red', { ...run, status: 'done' }, log);
  cleanupEndedTicket(mailbox, 'red', { ...run, status: 'fail' }, log);
  cleanupEndedTicket(mailbox, 'red', { ...run, status: 'active' }, log);
  cleanupEndedTicket(mailbox, 'red', { wi: 'w', removed: true }, log);
  await Promise.resolve();
  assert.deepEqual(calls, [['demo', 'w'], ['demo', 'w']]);
});

test('the guard maps fixed step, ticket butler and woken session ids to their project', async t => {
  const root = mkdtempSync(join(tmpdir(), 'exec-projectof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = makeGuard(root);
  await guard.open('w', lane, {});
  await guard.setWoken('w', 'beta', { session: sesB });
  const members = guard.members('w');
  assert.equal(guard.placeOfFixed(members.agents.alpha!)?.project, 'demo');
  assert.equal(guard.placeOfFixed(members.butler)?.project, 'demo');
  assert.equal(guard.placeOfSession(sesB)?.project, 'demo');
  assert.deepEqual([guard.placeOfFixed('unknown'), guard.placeOfSession('unknown')], [undefined, undefined]);
});

test('mintStepToken always issues a step credential with ledger round zero', () => {
  const tokens = new TokenRegistry();
  const token = mintStepToken(tokens, { cell: 'red', wi: 'w', step: 'alpha', spawnN: 3, project: 'demo' });
  const claims = tokens.resolve(`Bearer ${token}`);
  assert.equal(claims?.step, 'alpha');
  assert.equal(claims?.round, 0);
});

test('stepDispatch and butlerPass build matching env, bind session, and revoke cleanly', t => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokens = new TokenRegistry();
  const dispatch = stepDispatch(
    tokens,
    () => ({
      cfg: {
        socketPath: '/tmp/pf.sock',
        harnessRoot: '/h',
        dataDir: '/d',
        operatorAgentDir: '/op',
        operatorAgentDirExplicit: true,
        supervision: { toolWindowMs: 45_000 },
      },
      core: { commandPath: '/usr/bin/pf' },
      live: { getAgentLanguage: () => 'zh' },
    }) as never,
    { PATH: '/bin', POLYFORGE_CONFIG_DIR: '/cfg' },
    { cell: '@runs', daemonID: 'd-1', workspaces: () => ['/ws'], run: () => ({ seq: 7, project: 'runs' }) },
  );
  const issued = dispatch('run_1', 'write');
  assert.equal(issued.language, 'zh');
  assert.equal(issued.stationPath, '/bin');
  assert.equal(issued.commandPath, '/usr/bin/pf');
  assert.deepEqual(issued.stepAgent, { harnessRoot: '/h', operatorAgentDir: '/op', operatorAgentDirExplicit: true });
  assert.equal(issued.env.PF_DAEMON_ID, 'd-1');
  assert.equal(issued.env.PF_DAEMON_SOCKET, '/tmp/pf.sock');
  assert.equal(issued.env.PF_STATION_WORKSPACES, '["/ws"]');
  assert.equal(issued.env.POLYFORGE_CONFIG_DIR, '/cfg');
  assert.equal(issued.env.PF_TOOL_WINDOW_MS, '45000');
  issued.bind('s-1');
  const stepClaims = tokens.resolve(`Bearer ${issued.env.PF_STEP_TOKEN}`);
  assert.equal(stepClaims?.wi, 'run_1');
  assert.equal(stepClaims?.step, 'write');
  assert.equal(stepClaims?.session, 's-1');
  assert.equal(stepClaims?.spawnN, 7);
  issued.revoke();
  assert.equal(tokens.resolve(`Bearer ${issued.env.PF_STEP_TOKEN}`), null);

  const pass = butlerPass(tokens, '@runs', 'runs', '/tmp/pf.sock')('run_1', 2);
  assert.equal(pass.env.PF_DAEMON_SOCKET, '/tmp/pf.sock');
  pass.bind('b-1');
  const butlerClaims = tokens.resolve(`Bearer ${pass.env.PF_BUTLER_TOKEN}`);
  assert.equal(butlerClaims?.kind, 'butler');
  assert.equal(butlerClaims?.wi, 'run_1');
  assert.equal(butlerClaims?.session, 'b-1');
  assert.equal(butlerClaims?.spawnN, 2);
  pass.revoke();
  assert.equal(tokens.resolve(`Bearer ${pass.env.PF_BUTLER_TOKEN}`), null);
});
