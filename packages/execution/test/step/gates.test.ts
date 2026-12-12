// gates (polyforge#286 dev.29 E1; TS-SPLIT §4 E1, plan-arch §3): the step face under its step token.
// G6 — a step token's hand-off is accepted once and ends the dispatch (its tokens revoked); a token that names no
// live dispatch (revoked, unknown, superseded), a task token and the user face are refused DAEMON-403; a hub.attrs
// write outside the step's lane whitelist is refused. G2 前置 — a hand-off over the station's real socket, a raw
// node:net request carrying the token (C6's TS pf not merged yet). G3 前置 — a station killed -9 after the call line,
// before the result line: the call counts as not done, and the re-dispatch hands off exactly once.
// The socket cases run in a network namespace (tools/netns-run.sh); every socket lives in a fresh temp dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as capsule from '../../src/capsule/index.ts';
import { PfError } from '@polyforge/kernel';
import * as stepcall from '@polyforge/pf-engine/stepcall';
import { TokenRegistry, type Claims } from '../../../identity/src/index.ts';
import { identify } from '../../../../apps/station/src/guard/index.ts';
import { DEFAULT_PROFILE, Router } from '../../../../apps/station/src/routes/index.ts';
import { listenStation } from '../../../../apps/station/src/server/index.ts';
import { registerStep } from '../../src/step/index.ts';
import { Fixture, T, answerOf, c4Body } from './fixtures.ts';

const claimsOf = (wi: string, step: string, spawnN: number, kind: Claims['kind'] = 'step'): Claims => ({ cell: DEFAULT_PROFILE, wi, step, round: 1, spawnN, kind });
const handoffBody = (body = c4Body()) => Buffer.from(JSON.stringify({ args: { status: 'done', body }, verb: 'handoff' }));

/** The station's router over the fixture's Cell, the step face registered (E6 assembles it so). */
function stationRouter(f: Fixture): Router {
  const router = new Router({ hubs: { resolve: (profile: string) => ({ profile }) } });
  registerStep(router, f.deps);
  return router;
}

/** One request through the router as the socket face makes it: the guard's identify, then dispatch. */
async function viaRouter(router: Router, tokens: TokenRegistry, authorization: string | undefined, body: Uint8Array) {
  const id = identify('POST', '/step/call', authorization, undefined, tokens);
  return answerOf(await router.dispatch({ method: 'POST', path: '/step/call', body }, id));
}

test('G6 red-green: a dispatch hands off once — its second hand-off is refused DAEMON-409', T, async (t) => {
  const f = new Fixture('wi_g6a');
  t.after(() => f.cleanup());
  f.as('build', 1);
  let a = await f.callRaw(handoffBody());
  assert.equal(a.code, 200, a.body);
  a = await f.callRaw(handoffBody());
  assert.equal(a.code, 409, a.body);
  assert.match(a.body, /"code":"DAEMON-409"/);
  assert.match(a.body, /this dispatch \(step build, spawn 1\) already handed off done \(call 1\) — a dispatch hands off once: end your turn/);
  assert.equal(f.handoffDoc().split('由 daemon 盖章').length - 1, 1);
  const lines = await f.ledger();
  assert.deepEqual(lines.map((l) => `${l.kind}:${l.outcome ?? ''}:${l.code ?? ''}`), ['call::', 'result:ok:', 'call::', 'result:refused:DAEMON-409']);
});

test('G6: a step token through the router — accepted once, its tokens revoked, a concurrent second 409, a later one DAEMON-403', T, async (t) => {
  const f = new Fixture('wi_g6b');
  t.after(() => f.cleanup());
  f.as('build', 1);
  const router = stationRouter(f);
  const secret = f.tokens.mint(claimsOf(f.wi, 'build', 1));
  const id = identify('POST', '/step/call', 'Bearer ' + secret, undefined, f.tokens);
  // two calls of the dispatch in flight at once: both passed the guard; the capsule lock serializes them
  const codes = (await Promise.all([1, 2].map(() => router.dispatch({ method: 'POST', path: '/step/call', body: handoffBody() }, id)))).map((r) => r.status);
  assert.deepEqual(codes.sort(), [200, 409]);
  assert.deepEqual(f.revoked, [[f.wi, 'build', 1]], 'the accepted hand-off revokes its dispatch once');
  assert.equal(f.tokens.resolve('Bearer ' + secret), null);
  assert.throws(
    () => identify('POST', '/step/call', 'Bearer ' + secret, undefined, f.tokens),
    (e: unknown) => e instanceof PfError && e.code === 'DAEMON-403' && /names no live dispatch/.test(e.detail),
  );
  assert.equal((await f.ledger()).filter((l) => l.kind === stepcall.KindResult && l.outcome === stepcall.OutcomeOK).length, 1);
});

test('G6: a token naming no live dispatch, a task token and the user face are refused DAEMON-403, nothing recorded', T, async (t) => {
  const f = new Fixture('wi_g6c');
  t.after(() => f.cleanup());
  f.as('build', 1);
  const router = stationRouter(f);
  // another station's (or a forged) token: unknown to this registry
  const foreign = new TokenRegistry().mint(claimsOf(f.wi, 'build', 1));
  assert.throws(() => identify('POST', '/step/call', 'Bearer ' + foreign, undefined, f.tokens), (e: unknown) => e instanceof PfError && e.code === 'DAEMON-403');
  // a malformed header never falls back to the user face
  assert.throws(() => identify('POST', '/step/call', 'Bearer pfst_x', undefined, f.tokens), (e: unknown) => e instanceof PfError && e.code === 'DAEMON-403');
  // a task token: the guard's task refusal before the route
  const task = f.tokens.mint(claimsOf('', 'task_7', 1, 'task'));
  let a = await viaRouter(router, f.tokens, 'Bearer ' + task, handoffBody());
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /the caller belongs to the task process tree of task_7/);
  // the user face (no token): the route's own refusal
  a = await viaRouter(router, f.tokens, undefined, handoffBody());
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /\/step\/call: serves step agents only \(the caller is no step process of this daemon\)/);
  // a superseded dispatch: the runtime revokes spawn 1 when the fence moves to spawn 2
  const old = f.tokens.mint(claimsOf(f.wi, 'build', 1));
  const cur = f.tokens.mint(claimsOf(f.wi, 'build', 2));
  f.tokens.revokeDispatch(f.wi, 'build', 1);
  assert.throws(() => identify('POST', '/step/call', 'Bearer ' + old, undefined, f.tokens), (e: unknown) => e instanceof PfError && e.code === 'DAEMON-403');
  assert.equal((await f.ledger()).length, 0, 'a refused caller left a ledger line');
  assert.equal(f.handoffDoc(), '');
  // a step token whose work item has no live job on the Cell: Go's "not running on this daemon", nothing recorded
  const gone = f.tokens.mint(claimsOf('wi_gone', 'build', 1));
  a = await viaRouter(router, f.tokens, 'Bearer ' + gone, handoffBody());
  assert.equal(a.code, 404, a.body);
  assert.match(a.body, /work item wi_gone of the calling step is not running on this daemon/);
  assert.equal((await f.ledger()).length, 0);
  // the live dispatch's own token still serves it, recorded under its own spawn
  f.as('build', 2);
  a = await viaRouter(router, f.tokens, 'Bearer ' + cur, handoffBody(c4Body(stepcall.reentrySectionOf(stepcall.LangZhCN))));
  assert.equal(a.code, 200, a.body);
  const lines = await f.ledger();
  assert.equal(stepcall.handoffOf(lines, 'build', 1), null);
  assert.equal(stepcall.handoffOf(lines, 'build', 2)?.handoff?.status, 'done');
});

test("G6: hub.attrs outside the step's lane whitelist is refused DAEMON-403, nothing recorded", T, async (t) => {
  const f = new Fixture('wi_g6d');
  t.after(() => f.cleanup());
  const lane = join(f.capDir, capsule.DirWorkflows, 'develop', 'workflow.yaml');
  writeFileSync(lane, readFileSync(lane, 'utf8').replace('  - id: sync\n', '  - id: sync\n    hub: { verbs: [get, batch], attrs: [integration] }\n'));
  f.as('sync', 1);
  let a = await f.call('hub.attrs', { target: 'wi_x', name: 'note', value: 'v' });
  assert.equal(a.code, 403, a.body);
  assert.ok(a.body.includes(`hub: attrs refused: step sync may not write attrs key \\"note\\" (the step's hub.attrs: [integration])`), a.body);
  a = await f.call('hub.batch', { ops: [{ verb: 'attrs', target: 'wi_x', name: 'integration', value: 1 }, { verb: 'attrs', target: 'wi_x', name: 'state', value: 2 }] });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /op 2: attrs refused: step sync may not write attrs key/);
  a = await f.call('hub.wrap-attrs', { name: 'landing', value: 1 });
  assert.equal(a.code, 403, a.body);
  assert.match(a.body, /pf step hub wrap-attrs refused: step sync may not call it \(the step's hub whitelist: \[get attrs batch\]\)/);
  assert.equal(stepcall.pendingOps(await f.ledger(), 'sync', 1).length, 0);
  a = await f.call('hub.attrs', { target: 'wi_x', name: 'integration', value: { state: 'landed' } });
  assert.equal(a.code, 200, a.body);
  assert.equal(stepcall.pendingOps(await f.ledger(), 'sync', 1).length, 1);
});

/** One raw HTTP/1.1 exchange over the unix socket (C0 F6's wire: write, no end; Connection: close). */
function rawExchange(sock: string, request: Buffer): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    const chunks: Buffer[] = [];
    c.on('connect', () => c.write(request));
    c.on('data', (d) => chunks.push(d));
    c.on('error', reject);
    c.on('close', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const at = raw.indexOf('\r\n\r\n');
      if (at < 0) return reject(new Error('no answer head: ' + JSON.stringify(raw)));
      const head = raw.slice(0, at);
      let body = raw.slice(at + 4);
      if (/\r\ntransfer-encoding: chunked/i.test(head)) {
        let out = '';
        for (;;) {
          const nl = body.indexOf('\r\n');
          const n = parseInt(body.slice(0, nl), 16);
          if (!n) break;
          out += body.slice(nl + 2, nl + 2 + n);
          body = body.slice(nl + 2 + n + 2);
        }
        body = out;
      }
      resolve({ status: Number(head.split(' ')[1]), body });
    });
  });
}

function stepCallRequest(secret: string, body: Buffer): Buffer {
  const head = `POST /step/call HTTP/1.1\r\nHost: daemon\r\nAuthorization: Bearer ${secret}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
  return Buffer.concat([Buffer.from(head), body]);
}

test('G2 前置: a step hands off over the station socket with its token (raw node:net request)', T, async (t) => {
  const f = new Fixture('wi_g2');
  t.after(() => f.cleanup());
  f.as('build', 1);
  const server = await listenStation({ socket: join(f.root, 'daemon.sock'), router: stationRouter(f), tokens: f.tokens });
  t.after(() => server.close());
  const secret = f.tokens.mint(claimsOf(f.wi, 'build', 1));
  let a = await rawExchange(server.socket, stepCallRequest(secret, handoffBody()));
  assert.equal(a.status, 200, a.body);
  assert.deepEqual(JSON.parse(a.body), { call: 1, path: capsule.HandoffMD, round: 1, spawn: 1, status: 'done', step: 'build', to: '' });
  const lines = await f.ledger();
  assert.deepEqual(lines.map((l) => `${l.kind}:${l.verb}:${l.outcome ?? ''}`), ['call:handoff:', 'result:handoff:ok']);
  assert.equal(f.handoffDoc().split('由 daemon 盖章').length - 1, 1);
  // the dispatch ended with its hand-off: its token reaches nothing any more
  a = await rawExchange(server.socket, stepCallRequest(secret, handoffBody()));
  assert.equal(a.status, 403, a.body);
  assert.match(a.body, /names no live dispatch/);
  assert.equal((await f.ledger()).length, 2);
});

test('G3 前置: killed -9 after the call line, the call counts as not done; the re-dispatch hands off exactly once', T, async (t) => {
  const f = new Fixture('wi_g3');
  t.after(() => f.cleanup());
  f.as('build', 1);
  const child = spawn(process.execPath, ['--conditions=source', fileURLToPath(new URL('./crashchild.ts', import.meta.url)), f.capDir, 'build', '1'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill('SIGKILL'));
  let out = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('in-verb')) resolve();
    });
    child.on('exit', (code) => reject(new Error(`the child exited ${code} before the crash window: ${out}`)));
  });
  child.kill('SIGKILL');
  await new Promise((r) => child.once('exit', r));
  let lines = await f.ledger();
  assert.deepEqual(lines.map((l) => `${l.kind}:${l.verb}:${Number(l.spawn)}`), ['call:handoff:1'], 'the crash left the call line alone');
  assert.equal(f.handoffDoc(), '');
  assert.equal(stepcall.handoffOf(lines, 'build', 1), null, 'a call without its result line is no hand-off');
  // the station restarts (a fresh registry: every old token is dead) and the driver re-dispatches as spawn 2
  f.as('build', 2);
  const reentry = c4Body(stepcall.reentrySectionOf(stepcall.LangZhCN));
  let a = await f.callRaw(handoffBody(reentry));
  assert.equal(a.code, 200, a.body);
  a = await f.callRaw(handoffBody(reentry));
  assert.equal(a.code, 409, a.body);
  lines = await f.ledger();
  assert.equal(stepcall.handoffOf(lines, 'build', 1), null);
  assert.equal(stepcall.handoffOf(lines, 'build', 2)?.handoff?.status, 'done');
  assert.equal(lines.filter((l) => l.kind === stepcall.KindResult && l.outcome === stepcall.OutcomeOK).length, 1);
  assert.equal(f.handoffDoc().split('由 daemon 盖章').length - 1, 1);
});

test('G3 前置: killed -9 after the section, before the result line — the ledger still says not done; the re-dispatch is the one accepted', T, async (t) => {
  const f = new Fixture('wi_g3b');
  t.after(() => f.cleanup());
  f.as('build', 1);
  // what that crash leaves: the call line, the section, no result line
  const call = await stepcall.append(f.capDir, { kind: stepcall.KindCall, step: 'build', round: 1, spawn: 1, verb: 'handoff' });
  await stepcall.appendHandoff(f.capDir, stepcall.renderSection({ call: call.seq, step: 'build', round: 1, spawn: 1, status: 'done', language: stepcall.LangZhCN }, c4Body()));
  assert.equal(stepcall.handoffOf(await f.ledger(), 'build', 1), null);
  f.as('build', 2);
  const a = await f.callRaw(handoffBody(c4Body(stepcall.reentrySectionOf(stepcall.LangZhCN))));
  assert.equal(a.code, 200, a.body);
  const lines = await f.ledger();
  assert.deepEqual(stepcall.stepHandoffs(lines, 'build').map((l) => Number(l.spawn)), [2]);
});
