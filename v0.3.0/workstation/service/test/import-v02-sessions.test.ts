// carries: v0.3.0/workstation/service/import-v02-sessions.ts v0.3.0/workstation/service/store.ts v0.3.0/workstation/service/station.ts
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { listClaudeForkEntries } from '../adapters/claude-fork.ts';
import type { Adapter, RuntimeInput } from '../adapters/types.ts';
import { readConfig } from '../config.ts';
import { claudeProjectDir, issueImportToken, revokeImportToken } from '../import-v02-sessions.ts';
import { createStation } from '../station.ts';
import { SessionStore } from '../store.ts';

const password = 'fixture only';
const origin = 'https://station.test';
const fixtures = new URL('../adapters/fixtures/', import.meta.url);
const importId = createHash('sha256').update('package one').digest('hex');
const otherImport = createHash('sha256').update('package two').digest('hex');
const oldClaude = '20000000-0000-4000-8000-000000000001';
type Reply = { status: number; body: Record<string, any> };

/** The v0.2 Pi session of the fork fixture: a branch, an abandoned root, images, a custom entry, an exact big integer. */
const piTranscript = () => readFile(new URL('pi-fork.jsonl', fixtures), 'utf8');
/** The v0.2 Claude transcript of the fork fixture, written under the old session id and the old /workspace. */
async function claudeTranscript() {
  return (await readFile(new URL('claude-fork.jsonl', fixtures), 'utf8')).replaceAll('@SESSION@', oldClaude).replaceAll('@CWD@', '/workspace');
}

function fakeAdapter() {
  const starts: RuntimeInput[] = [];
  const adapter: Adapter = {
    available: async () => true,
    async start(input) {
      starts.push(input);
      const emit = (event: Record<string, unknown>) => input.onEvent(event);
      return {
        async prompt(text) {
          emit({ type: 'agent_start' });
          emit({ type: 'message_end', message: { role: 'user', content: text } });
          if (text === 'hold') return;
          emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '收到' }] } });
          emit({ type: 'agent_settled' });
        },
        async abort() { emit({ type: 'agent_settled', aborted: true }); },
        close() {},
      };
    },
  };
  return { adapter, starts };
}

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-v02-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'work');
  const ws = join(workspace, 'ws');
  const state = join(root, 'state');
  const home = join(root, 'home');
  await mkdir(join(ws, 'sub'), { recursive: true });
  await mkdir(home);
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf') });
  await writeFile(join(state, 'workspaces.json'), JSON.stringify({ version: 1,
    workspaces: [{ path: ws, name: 'ws', addedAt: '2026-12-03T00:00:00.000Z' }] }), { mode: 0o600 });
  const pi = fakeAdapter();
  const claude = fakeAdapter();
  const station = createStation(config, { pi: pi.adapter, claude: claude.adapter });
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  t.after(() => station.close());
  const port = (station.server.address() as AddressInfo).port;
  const call = (method: string, path: string, { body, headers = {} }: { body?: unknown; headers?: Record<string, string> } = {}) =>
    new Promise<Reply>((resolve, reject) => {
      const data = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
      const req = request({ host: '127.0.0.1', port, path, method, headers: { host: config.origin.host,
        ...(data !== undefined && { 'content-type': 'application/json' }), ...headers } }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : {} });
        });
      });
      req.on('error', reject);
      req.end(data);
    });
  const login = await call('POST', '/api/web-auth', { body: { password } });
  assert.equal(login.status, 200);
  const cookie = await new Promise<string>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: '/api/web-auth', method: 'POST',
      headers: { host: config.origin.host, 'content-type': 'application/json' } }, res => {
      res.resume();
      resolve(String(res.headers['set-cookie']?.[0]).split(';', 1)[0]);
    });
    req.on('error', reject);
    req.end(JSON.stringify({ password }));
  });
  const grant = (id = importId) => {
    const issued = issueImportToken({ state, importId: id, workspace: ws, station: config });
    return { ...issued, token: async () => JSON.parse(await readFile(issued.tokenFile, 'utf8')).token as string };
  };
  const { tokenFile } = grant();
  const token = JSON.parse(await readFile(tokenFile, 'utf8')).token as string;
  const bearer = (value = token) => ({ authorization: `Bearer ${value}` });
  const importSession = (body: Record<string, unknown>, value = token, id = importId) =>
    call('POST', `/api/import-v02/${id}/sessions`, { body, headers: bearer(value) });
  const remove = (sessionId: string, value = token, id = importId) =>
    call('DELETE', `/api/import-v02/${id}/sessions/${sessionId}`, { headers: bearer(value) });
  const list = (value = token, id = importId) => call('GET', `/api/import-v02/${id}/sessions`, { headers: bearer(value) });
  const sessions = async () => (await call('GET', '/api/sessions', { headers: { cookie } })).body.sessions as Record<string, any>[];
  const agent = (id: string, body: unknown) => call('POST', `/api/agent/${id}`, { body, headers: { cookie, origin } });
  return { root, state, ws, home, config, call, cookie, token, bearer, grant, importSession, remove, list, sessions, agent,
    pi, claude, station };
}

/** A restarted store scans the same sessions and reports nothing skipped. */
function rescan(t: TestContext, state: string) {
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  try {
    const store = new SessionStore(state);
    assert.deepEqual(stderr.mock.calls.map(call => String(call.arguments[0])), []);
    return store;
  } finally { stderr.mock.restore(); }
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;

test('a token: the script reads the 0600 token file, the host keeps only its hash, and a new token replaces the old one', async t => {
  const { state, ws, list, token, grant } = await setup(t);
  const dir = join(state, 'imports', importId);
  assert.equal(await mode(dir), 0o700);
  const file = JSON.parse(await readFile(join(dir, 'token'), 'utf8'));
  assert.equal(await mode(join(dir, 'token')), 0o600);
  assert.match(file.token, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual({ ...file, token: undefined, expiresAt: undefined },
    { version: 1, importId, token: undefined, url: 'http://127.0.0.1:30141', host: 'station.test', workspace: ws, expiresAt: undefined });
  assert.ok(Math.abs(file.expiresAt - (Date.now() + 7 * 24 * 3600_000)) < 60_000);
  const stored = await readFile(join(dir, 'grant.json'), 'utf8');
  assert.equal(await mode(join(dir, 'grant.json')), 0o600);
  assert.equal(stored.includes(token), false);
  assert.equal(JSON.parse(stored).tokenSha256, createHash('sha256').update(token).digest('hex'));
  assert.equal((await list()).status, 200);

  const second = await grant().token();
  assert.notEqual(second, token);
  assert.deepEqual((await list()).body.code, 'token-invalid');
  assert.equal((await list(second)).status, 200);
  // A listen address on every interface is reached on loopback.
  const v6 = issueImportToken({ state, importId: otherImport, workspace: ws,
    station: { host: '::', port: 4615, origin: new URL('http://localhost:4615') } });
  assert.equal(JSON.parse(await readFile(v6.tokenFile, 'utf8')).url, 'http://[::1]:4615');
  assert.throws(() => issueImportToken({ state, importId: 'not-a-sha', workspace: ws, station: { host: '127.0.0.1', port: 1, origin: new URL(origin) } }));
  assert.throws(() => issueImportToken({ state, importId, workspace: join(ws, 'absent'), station: { host: '127.0.0.1', port: 1, origin: new URL(origin) } }));
});

test('a Pi session is imported: listed, resumable from its runtime directory with only the header changed, forkable, and the same after a restart', async t => {
  const { state, ws, importSession, sessions, agent, pi, call, cookie } = await setup(t);
  const original = await piTranscript();
  const reply = await importSession({ harness: 'pi', sourceKey: 'sessions/pi/one.jsonl', transcript: original, cwd: join(ws, 'sub'),
    title: '旧会话', createdAt: 1764000000000 });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const { sessionId } = reply.body;
  assert.deepEqual(reply.body, { ok: true, created: true, sessionId, harness: 'pi', cwd: join(ws, 'sub'), messages: 5 });

  const runtime = join(state, 'sessions', sessionId, 'runtime');
  assert.deepEqual(await readdir(runtime), [`${sessionId}.jsonl`]);
  const lines = (await readFile(join(runtime, `${sessionId}.jsonl`), 'utf8')).split('\n');
  const oldLines = original.split('\n');
  assert.deepEqual(JSON.parse(lines[0]), { ...JSON.parse(oldLines[0]), id: sessionId, cwd: join(ws, 'sub') });
  assert.deepEqual(lines.slice(1), oldLines.slice(1));

  const row = (await sessions()).find(session => session.id === sessionId);
  assert.equal(row?.name, '旧会话');
  assert.equal(row?.createdAt, 1764000000000);
  assert.equal(row?.workspace, ws);
  // The list dates it by its last message, not by the import.
  assert.equal(row?.lastMessageAt, 1795960810000);
  const history = await call('GET', `/api/sessions/${sessionId}`, { headers: { cookie } });
  assert.deepEqual(history.body.context.messages.map((message: any) => [message.role, message.content, message.timestamp]), [
    ['user', [{ type: 'text', text: '第一条' }], 1795960801000],
    ['assistant', [{ type: 'text', text: '答复' }], 1795960802000],
    ['user', [{ type: 'text', text: '看图' }, { type: 'image' }], 1795960806000],
    ['user', [{ type: 'image' }], 1795960807000],
    ['user', [{ type: 'text', text: 'tail' }], 1795960810000],
  ]);
  assert.equal(history.body.context.messages[1].model, 'gpt-4o');

  const restarted = rescan(t, state);
  assert.deepEqual(restarted.sessions.get(sessionId), JSON.parse(await readFile(join(state, 'sessions', sessionId, 'meta.json'), 'utf8')));
  assert.equal(restarted.sessions.get(sessionId)?.firstMessage, '第一条');

  // Continuing it starts Pi on the imported session in the new cwd; a fork from a projected prompt finds its native anchor.
  assert.equal((await agent(sessionId, { type: 'prompt', message: '继续' })).status, 200);
  assert.deepEqual(pi.starts.map(input => [input.id, input.cwd, input.stateDir]), [[sessionId, join(ws, 'sub'), runtime]]);
  const fork = await agent(sessionId, { type: 'fork', entryId: history.body.context.entryIds[2] });
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
});

test('a Claude session is imported: transcript under the cwd-named project with every frame moved, history on the fork anchors', async t => {
  const { state, ws, home, importSession, agent, claude, call, cookie } = await setup(t);
  const reply = await importSession({ harness: 'claude', sourceKey: 'sessions/claude/a.jsonl', transcript: await claudeTranscript() });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const { sessionId } = reply.body;
  const file = join(home, '.claude', 'projects', claudeProjectDir(ws), `${sessionId}.jsonl`);
  assert.deepEqual(reply.body, { ok: true, created: true, sessionId, harness: 'claude', cwd: ws, messages: 5, claudeTranscript: file });
  assert.equal(claudeProjectDir(ws), ws.replace(/[^a-zA-Z0-9]/g, '-'));
  assert.equal(await mode(file), 0o600);
  const frames = (await readFile(file, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  const before = (await claudeTranscript()).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.length, before.length);
  for (const [index, frame] of frames.entries()) {
    const old = before[index];
    const moved = { ...old, ...('sessionId' in old && { sessionId }), ...('cwd' in old && { cwd: ws }) };
    assert.deepEqual(frame, moved);
  }
  // Only the structured fields move: a quoted old id in a tool result stays as written.
  assert.ok(frames.some(frame => JSON.stringify(frame).includes(`quoted session ${oldClaude}`)));
  assert.deepEqual(await readdir(join(state, 'sessions', sessionId, 'runtime')), []);

  const history = await call('GET', `/api/sessions/${sessionId}`, { headers: { cookie } });
  const rows: [string, unknown][] = history.body.context.messages.map((message: any) => [message.role, message.content]);
  assert.deepEqual(rows, [
    ['user', [{ type: 'text', text: '第一问\n原样' }]],
    ['assistant', [{ type: 'text', text: '第一答' }]],
    ['user', [{ type: 'image' }]],
    ['assistant', [{ type: 'text', text: '已查看' }]],
    ['user', [{ type: 'text', text: 'branch here' }]],
  ]);
  const anchors = await listClaudeForkEntries({ id: sessionId, cwd: ws, stateDir: join(state, 'sessions', sessionId, 'runtime') });
  assert.deepEqual(anchors.map(anchor => anchor.content), rows.filter(([role]) => role === 'user').map(([, content]) => content));
  assert.equal(rescan(t, state).sessions.get(sessionId)?.harness, 'claude');

  const fork = await agent(sessionId, { type: 'fork', entryId: history.body.context.entryIds[2] });
  assert.equal(fork.status, 200, JSON.stringify(fork.body));
  assert.equal((await agent(sessionId, { type: 'prompt', message: '继续' })).status, 200);
  assert.deepEqual(claude.starts.map(input => [input.id, input.cwd]), [[sessionId, ws]]);
});

test('the same source answers its session once imported and is imported again after the owner deleted that session', async t => {
  const { importSession, call, cookie, list } = await setup(t);
  const body = { harness: 'pi', sourceKey: 'sessions/pi/one.jsonl', transcript: await piTranscript() };
  const first = await importSession(body);
  const again = await importSession({ ...body, transcript: 'not even read' });
  assert.deepEqual(again.body, { ...first.body, created: false });
  assert.equal((await list()).body.sessions.length, 1);

  const deleted = await call('POST', `/api/sessions/${first.body.sessionId}/delete`, { headers: { cookie, origin } });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
  assert.equal((await list()).body.sessions[0].state, 'missing');
  const third = await importSession(body);
  assert.equal(third.body.created, true);
  assert.notEqual(third.body.sessionId, first.body.sessionId);
  assert.deepEqual((await list()).body.sessions.map((row: any) => [row.sessionId, row.state]), [[third.body.sessionId, 'unchanged']]);
});

test('only the import token opens these routes: no cookie, no other import, no expired token for a new session, nothing after revocation', async t => {
  const { state, ws, call, cookie, token, importSession, list, remove, grant, sessions } = await setup(t);
  const body = { harness: 'pi', sourceKey: 'k', transcript: await piTranscript() };
  const refusal = async (reply: Promise<Reply>, status: number, code: string) => {
    const { status: got, body } = await reply;
    assert.deepEqual([got, body.code, body.ok, body.outcome], [status, code, false, 'refused']);
  };
  await refusal(call('POST', `/api/import-v02/${importId}/sessions`, { body, headers: { cookie, origin } }), 401, 'token-required');
  await refusal(call('GET', `/api/import-v02/${importId}/sessions`, { headers: { authorization: `Basic ${token}` } }), 401, 'token-required');
  await refusal(importSession(body, 'A'.repeat(43)), 401, 'token-invalid');
  const other = await grant(otherImport).token();
  await refusal(importSession(body, other), 401, 'token-invalid');
  await refusal(list(token, otherImport), 401, 'token-invalid');
  await refusal(call('GET', '/api/import-v02/not-a-sha/sessions', { headers: { authorization: `Bearer ${token}` } }), 401, 'token-invalid');
  await refusal(call('PUT', `/api/import-v02/${importId}/sessions`, { body: {}, headers: { authorization: `Bearer ${token}` } }), 405, 'method-not-allowed');
  // Other /api/import-v02 paths are not this module's: they need the host login.
  assert.equal((await call('GET', `/api/import-v02/${importId}/upload`, { headers: { authorization: `Bearer ${token}` } })).status, 401);

  const imported = await importSession(body);
  assert.equal(imported.status, 200);
  // Expired: no new session, while the list and the undo still work.
  const expired = issueImportToken({ state, importId, workspace: ws, station: { host: '127.0.0.1', port: 30141, origin: new URL(origin) }, ttlMs: -1 });
  const old = JSON.parse(await readFile(expired.tokenFile, 'utf8')).token;
  await refusal(importSession({ ...body, sourceKey: 'k2' }, old), 401, 'token-expired');
  assert.equal((await list(old)).status, 200);
  assert.equal((await remove(imported.body.sessionId, old)).body.outcome, 'removed');

  const revoked = await call('DELETE', `/api/import-v02/${importId}/token`, { headers: { authorization: `Bearer ${old}` } });
  assert.deepEqual(revoked.body, { ok: true, revoked: true });
  assert.equal(existsSync(join(state, 'imports', importId, 'token')), false);
  assert.equal(existsSync(join(state, 'imports', importId, 'grant.json')), false);
  await refusal(list(old), 401, 'token-invalid');
  await refusal(importSession(body, old), 401, 'token-invalid');
  revokeImportToken(state, otherImport);
  await refusal(list(other, otherImport), 401, 'token-invalid');
  assert.deepEqual(await sessions(), []);
});

test('a refused import leaves nothing behind', async t => {
  const { state, ws, root, home, importSession } = await setup(t);
  const pi = await piTranscript();
  const claude = await claudeTranscript();
  await symlink(join(ws, 'sub'), join(ws, 'link'));
  await mkdir(join(root, 'outside'));
  const cases: [Record<string, unknown>, number, string][] = [
    [{ harness: 'pi', sourceKey: 'k' }, 400, 'invalid-request'],
    [{ harness: 'codex', sourceKey: 'k', transcript: pi }, 400, 'invalid-request'],
    [{ harness: 'pi', sourceKey: '', transcript: pi }, 400, 'invalid-request'],
    [{ harness: 'pi', sourceKey: 'a\nb', transcript: pi }, 400, 'invalid-request'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, extra: 1 }, 400, 'invalid-request'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, title: 'two\nlines' }, 400, 'invalid-request'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, createdAt: Date.now() + 3600_000 }, 400, 'invalid-request'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, cwd: join(root, 'outside') }, 400, 'invalid-cwd'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, cwd: join(ws, 'absent') }, 400, 'invalid-cwd'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, cwd: join(ws, 'link') }, 400, 'invalid-cwd'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi, cwd: 'relative' }, 400, 'invalid-cwd'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi.replace('"version":3', '"version":2') }, 422, 'invalid-transcript'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi.replace('"parentId":"0000000a"', '"parentId":"missing"') }, 422, 'invalid-transcript'],
    [{ harness: 'pi', sourceKey: 'k', transcript: pi.split('\n')[0] }, 422, 'invalid-transcript'],
    [{ harness: 'pi', sourceKey: 'k', transcript: '' }, 422, 'invalid-transcript'],
    [{ harness: 'claude', sourceKey: 'k', transcript: claude.replace('-000000000003"', '-000000000002"') }, 422, 'invalid-transcript'],
    [{ harness: 'claude', sourceKey: 'k', transcript: claude.replace('"parentUuid":"10000000-0000-4000-8000-000000000011"', '"parentUuid":"10000000-0000-4000-8000-000000000099"') }, 422, 'invalid-transcript'],
    [{ harness: 'claude', sourceKey: 'k', transcript: '{"type":"queue-operation","sessionId":"x"}\n' }, 422, 'invalid-transcript'],
    [{ harness: 'claude', sourceKey: 'k', transcript: `${claude}{"type":` }, 422, 'invalid-transcript'],
  ];
  for (const [body, status, code] of cases) {
    const reply = await importSession(body);
    assert.deepEqual([reply.status, reply.body.code], [status, code], JSON.stringify(body).slice(0, 200));
  }
  const notJson = await importSession('{"harness":' as unknown as Record<string, unknown>);
  assert.deepEqual([notJson.status, notJson.body.code], [400, 'invalid-request']);
  const big = await importSession({ harness: 'pi', sourceKey: 'k', transcript: `${pi}${' '.repeat(64 * 1024 * 1024)}` });
  assert.deepEqual([big.status, big.body.code], [413, 'too-large']);

  assert.deepEqual((await readdir(join(state, 'sessions'))).filter(name => !name.startsWith('.removed-')), []);
  assert.deepEqual(existsSync(join(home, '.claude', 'projects')) ? await readdir(join(home, '.claude', 'projects', claudeProjectDir(ws))) : [], []);
  assert.equal(existsSync(join(state, 'imports', importId, 'sessions.json')), false);
});

test('undo removes only this import\'s unchanged sessions, with the Claude transcript and its sidecar; changed and running ones stay', async t => {
  const { state, ws, home, importSession, remove, list, agent, call, cookie, grant, sessions } = await setup(t);
  const pi = await piTranscript();
  const claude = await claudeTranscript();
  const ids: Record<string, string> = {};
  for (const [key, harness, transcript] of [['seen', 'pi', pi], ['prompted', 'pi', pi], ['renamed', 'claude', claude],
    ['running', 'pi', pi], ['claude', 'claude', claude], ['gone', 'pi', pi], ['terminal', 'claude', claude]] as const) {
    const reply = await importSession({ harness, sourceKey: key, transcript });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    ids[key] = reply.body.sessionId;
  }
  const otherToken = await grant(otherImport).token();
  const foreign = await importSession({ harness: 'pi', sourceKey: 'seen', transcript: pi }, otherToken, otherImport);
  const created = await call('POST', '/api/agent/new', { body: { type: 'ensure_session', harness: 'pi', cwd: ws }, headers: { cookie, origin } });
  assert.equal(created.status, 200, JSON.stringify(created.body));

  // Seen and archived is not a change; a prompt, a rename and a run in progress are.
  const patch = (id: string, body: unknown) => call('PATCH', `/api/sessions/${id}`, { body, headers: { cookie, origin } });
  assert.equal((await patch(ids.seen, { seenAt: Date.now() })).status, 200);
  assert.equal((await patch(ids.seen, { archived: true })).status, 200);
  assert.equal((await agent(ids.prompted, { type: 'prompt', message: '继续' })).status, 200);
  assert.equal((await patch(ids.renamed, { name: '我的' })).status, 200);
  assert.equal((await agent(ids.running, { type: 'prompt', message: 'hold' })).status, 200);
  assert.equal((await call('POST', `/api/sessions/${ids.gone}/delete`, { headers: { cookie, origin } })).status, 200);
  const claudeFile = join(home, '.claude', 'projects', claudeProjectDir(ws), `${ids.claude}.jsonl`);
  const sidecar = join(home, '.claude', 'projects', claudeProjectDir(ws), ids.claude);
  await mkdir(join(sidecar, 'subagents'), { recursive: true });
  await writeFile(join(sidecar, 'subagents', 'agent-1.jsonl'), '{}\n');
  // Resumed in a terminal (`claude --resume`): only Claude's own transcript moved on.
  const terminalFile = join(home, '.claude', 'projects', claudeProjectDir(ws), `${ids.terminal}.jsonl`);
  await writeFile(terminalFile, `${await readFile(terminalFile, 'utf8')}{"type":"last-prompt","sessionId":"${ids.terminal}"}\n`);

  const states = Object.fromEntries((await list()).body.sessions.map((row: any) => [row.sourceKey, row.state]));
  assert.deepEqual(states, { seen: 'unchanged', prompted: 'changed', renamed: 'changed', running: 'running', claude: 'unchanged', gone: 'missing',
    terminal: 'changed' });

  const outcome = async (id: string) => {
    const { status, body } = await remove(id);
    return [status, body.outcome, body.code];
  };
  assert.deepEqual(await outcome(ids.seen), [200, 'removed', undefined]);
  assert.deepEqual(await outcome(ids.claude), [200, 'removed', undefined]);
  assert.deepEqual(await outcome(ids.gone), [200, 'missing', undefined]);
  assert.deepEqual(await outcome(ids.prompted), [409, 'refused', 'session-changed']);
  assert.deepEqual(await outcome(ids.renamed), [409, 'refused', 'session-changed']);
  assert.deepEqual(await outcome(ids.running), [409, 'refused', 'session-running']);
  assert.deepEqual(await outcome(ids.terminal), [409, 'refused', 'session-changed']);
  assert.deepEqual(await outcome(foreign.body.sessionId), [404, 'refused', 'not-imported']);
  assert.deepEqual(await outcome(created.body.sessionId), [404, 'refused', 'not-imported']);
  assert.deepEqual(await outcome(ids.seen), [404, 'refused', 'not-imported']);
  assert.deepEqual((await remove('not-a-uuid')).body.code, 'invalid-request');

  assert.equal(existsSync(claudeFile), false);
  assert.equal(existsSync(sidecar), false);
  assert.equal(existsSync(join(home, '.claude', 'projects', claudeProjectDir(ws), `${ids.renamed}.jsonl`)), true);
  const left = new Set((await sessions()).map(row => row.id));
  assert.equal(existsSync(terminalFile), true);
  assert.deepEqual([...left].sort(), [ids.prompted, ids.renamed, ids.running, ids.terminal, foreign.body.sessionId, created.body.sessionId].sort());
  assert.deepEqual(new Set(rescan(t, state).sessions.keys()), left);
  assert.deepEqual((await list()).body.sessions.map((row: any) => row.sourceKey).sort(), ['prompted', 'renamed', 'running', 'terminal']);
  // The kept ones are still this import's: the next undo pass still names them.
  await agent(ids.running, { type: 'abort' });
  await eventually(async () => (await list()).body.sessions.find((row: any) => row.sourceKey === 'running').state, value => value !== 'running');
});

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) assert.fail(`Condition not met: ${JSON.stringify(value)}`);
    await delay(20);
  }
}

test('revoking keeps the record, so a token issued again for the same package answers the kept sessions by source', async t => {
  const { importSession, call, token, grant, list } = await setup(t);
  const body = { harness: 'pi', sourceKey: 'kept', transcript: await piTranscript() };
  const first = await importSession(body);
  assert.equal((await call('DELETE', `/api/import-v02/${importId}/token`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
  const renewed = await grant().token();
  const again = await importSession(body, renewed);
  assert.deepEqual([again.body.created, again.body.sessionId], [false, first.body.sessionId]);
  assert.equal((await list(renewed)).body.sessions.length, 1);
});

test('a Claude project directory is named as Claude 2.1.329 names it, a long path included', () => {
  assert.equal(claudeProjectDir('/tmp/vsess probe.dir_x-y+z'), '-tmp-vsess-probe-dir-x-y-z');
  // Measured (lanes/D26-dist/MIG-VSESS/logs/claude-longpath-probe.log): 200 characters, '-', the path's hash in base 36.
  const long = `/tmp/vsess-claude-long-G6VI9B/${'a'.repeat(120)}/${'b'.repeat(120)}`;
  assert.equal(claudeProjectDir(long), `${long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200)}-oizmm1`);
});

test('the store removes an imported session only while it is as published: same history, runtime files and metadata', async t => {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'pf-import-store-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const store = new SessionStore(state);
  const rows = [{ message: { role: 'user' as const, content: [{ type: 'text' as const, text: '一' }] }, at: 1700000000000 }];
  const publish = (name: string) => {
    const staged = store.importSession('pi', '/work', { createdAt: 1600000000000, title: name });
    return staged.publish(rows);
  };
  const kept = [publish('history'), publish('runtime'), publish('meta')];
  const removed = publish('removed');
  await writeFile(join(state, 'sessions', kept[0].session.id, 'history.jsonl'), '{}\n', { flag: 'a' });
  await writeFile(join(state, 'sessions', kept[1].session.id, 'runtime', 'native.jsonl'), '{}\n');
  store.update(kept[2].session, { title: '改名' });
  store.update(removed.session, { seenAt: Date.now(), archived: true });
  for (const { session, fingerprint } of kept) assert.equal(store.removeImported(session.id, fingerprint), 'changed');
  const dropped: string[] = [];
  assert.equal(store.removeImported(removed.session.id, removed.fingerprint, id => { dropped.push(id); store.remove(id); }), 'removed');
  assert.deepEqual(dropped, [removed.session.id]);
  assert.equal(store.removeImported(removed.session.id, removed.fingerprint), 'missing');
  assert.deepEqual([...rescan(t, state).sessions.keys()].sort(), kept.map(({ session }) => session.id).sort());
  assert.equal(store.sessions.get(kept[0].session.id)?.createdAt, 1600000000000);
});
