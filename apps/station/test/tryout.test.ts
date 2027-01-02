// carries: apps/station/src/services.ts, apps/station/src/station.ts, apps/station/src/faces/sessions.ts, packages/execution/src/station/ticket-mail.ts, packages/session/src/service/pages.ts, packages/session/src/service/tryout.ts, packages/session/src/internal-session.ts, packages/session/src/pi-background.ts
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { groupEmpty } from '@polyforge/kernel';
import { eventually } from '../../../test/fixtures/teardown.ts';
import { agentWorld } from './engine/agent-world.ts';
import { fixtureKey, nativeHost, repo } from './fixtures/native-host.ts';
import { owner } from '../src/services.ts';

test('station hides tryout sessions from pf agent list, AIHub reporting, blocks pf agent start and rejects mail replies to tryout', { timeout: 30_000 }, async t => {
  const { root, services, pf, session, makeAgent, latest, restart } = await agentWorld(t, { projects: ['default/polyforge'] });
  const peerId = await session();
  const id = await makeAgent({ name: '草稿测试员', prompt: '旧版提示词。' });
  await services.sessions.agents.change(owner, { action: 'draft', id });
  await services.sessions.agents.change(owner, { action: 'draft-change', id, change: { prompt: '新版试用提示词。' } });
  await services.sessions.agents.change(owner, { action: 'draft-change', id, change: { public: true } });

  const opened = await services.sessions.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: root,
    project: 'default/polyforge',
  });
  const tryId = opened.sessionId;
  services.sessions.hostFor(services.sessions.store.sessions.get(tryId)!);
  const turn = services.sessions.turn(owner, { id: tryId, text: '试用第一句' });
  await new Promise(resolve => setImmediate(resolve));
  latest(tryId).settle();
  await turn;
  assert.match(latest(tryId).agentPrompt!, /^新版试用提示词。/);

  const listed = await pf(undefined, ['--json', 'agent', 'list']);
  assert.equal(listed.code, 0, listed.stderr);
  const { agents: rows } = JSON.parse(listed.stdout) as { agents: { address?: string }[] };
  assert.equal(rows.some(row => row.address?.includes(tryId)), false);

  assert.deepEqual(services.projectsOf(tryId), []);

  const refused = await pf(tryId, ['agent', 'start', '--agent', 'review', '--text', '请帮我审']);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /试用会话不能派别的智能体/);

  const sent = await pf(tryId, ['--json', 'msg', 'send', '--to', `agent:${peerId}@localhost`, '--text', '打个招呼']);
  assert.equal(sent.code, 0, sent.stderr);
  const { id: msgId } = JSON.parse(sent.stdout) as { id: string };
  latest(peerId).settle();
  const tryPromptsBefore = latest(tryId).prompts.length;
  const replied = await pf(peerId, ['--json', 'msg', 'reply', msgId, '--text', '不应该送达试用']);
  assert.notEqual(replied.code, 0, 'reply delivery to tryout session must fail at delivery entry');
  assert.match(replied.stderr, /session-internal/);
  assert.equal(latest(tryId).prompts.length, tryPromptsBefore, 'tryout session must never be woken by mail reply');

  const editId = (await services.sessions.ensure(owner, { type: 'ensure_session', draft: id })).sessionId;
  services.sessions.hostFor(services.sessions.store.sessions.get(editId)!);
  void services.sessions.turn(owner, { id: editId, text: '帮我改草稿' }).catch(() => {});
  await eventually(() => assert.equal(latest(editId)?.prompts.length, 1));
  services.leaveGoOn();
  await restart({ stop: true });
  await eventually(() => assert.match(latest(editId).prompts.at(-1)!, /主机刚重启过/));
});

test('workspace deregistration ignores tryout session count and deletes tryout sessions without touching workspace files', { timeout: 30_000 }, async t => {
  const { root: ws, services, makeAgent } = await agentWorld(t);
  const id = await makeAgent({ name: '临时试用', prompt: '原提示词。' });
  await services.sessions.agents.change(owner, { action: 'draft', id });
  await services.sessions.agents.change(owner, { action: 'draft-change', id, change: { prompt: '改后的提示词。' } });
  const { sessionId: tryId } = await services.sessions.ensure(owner, {
    type: 'ensure_session',
    tryout: { kind: 'agent', id },
    cwd: ws,
  });
  const touched = join(ws, 'edited-by-tryout.txt');
  writeFileSync(touched, 'keep-me');

  assert.deepEqual(services.sessions.busyHolds(ws), []);
  await services.sessions.stopInside(ws);
  assert.equal(services.sessions.store.sessions.has(tryId), false);
  assert.equal(existsSync(touched), true);
});

test('real station SIGKILL with running Pi tryout background task cleans process group before catchUp on restart', { timeout: 60_000 }, async t => {
  const { dir, state, home, ws, current, env, start } = await nativeHost(t, false);
  const bgInfoFile = join(dir, 'bg-info.json'), orderFile = join(dir, 'wake-order.json');
  const piWrapper = join(dir, 'pi-tryout-wrapper.mjs');
  const piFixture = join(repo, 'packages/session/src/adapters/fixtures/pi.mjs');
  const commonPath = join(repo, 'packages/session/src/pi-extensions/common.ts');
  await writeFile(piWrapper, `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { polyforgeDataRoot, procStartTime } from ${JSON.stringify(commonPath)};

const args = process.argv.slice(2);
const sidIndex = args.indexOf('--session-id');
const sessionId = sidIndex >= 0 ? args[sidIndex + 1] : undefined;
const bgInfo = existsSync(${JSON.stringify(bgInfoFile)}) ? JSON.parse(readFileSync(${JSON.stringify(bgInfoFile)}, 'utf8')) : undefined;
if (sessionId && !args.includes('--no-session') && process.env.PF_TRYOUT_BOOT === '2' && bgInfo && !existsSync(${JSON.stringify(orderFile)})) {
  let bgAlive = false;
  try { process.kill(-bgInfo.pgid, 0); bgAlive = true; } catch {}
  writeFileSync(${JSON.stringify(orderFile)}, JSON.stringify({ tryoutExists: existsSync(join(${JSON.stringify(state)}, 'sessions', bgInfo.sessionId)), bgAlive }));
}
if (sessionId && !args.includes('--no-session') && !bgInfo && JSON.parse(readFileSync(join(${JSON.stringify(state)}, 'sessions', sessionId, 'meta.json'), 'utf8')).tryout) {
  const taskId = randomUUID();
  const taskDir = join(polyforgeDataRoot(process.env.HOME), 'bg-tasks', sessionId, taskId);
  mkdirSync(taskDir, { recursive: true });
  const bg = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300)); setInterval(() => {}, 1000);'], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, PF_STATION_SESSION: sessionId },
  });
  bg.unref();
  const wrapperStart = procStartTime(bg.pid);
  writeFileSync(join(taskDir, 'task.json'), JSON.stringify({
    id: taskId, sessionId, status: 'running', wrapperPid: bg.pid, wrapperStart,
  }));
  writeFileSync(${JSON.stringify(bgInfoFile)}, JSON.stringify({ sessionId, pgid: bg.pid, taskDir }));
}
await import(${JSON.stringify(piFixture)});
`);
  await chmod(piWrapper, 0o755);
  Object.assign(env, { PF_STATION_PI: piWrapper });

  const base = `http://127.0.0.1:${env.PF_STATION_PORT}`;
  let cookie = '';
  const post = async (path: string, body: unknown) => {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 200, `${path}: ${await res.clone().text()}`);
    return res;
  };
  const boot = async () => {
    const end = await start();
    cookie = '';
    const auth = await post('/api/web-auth', { password: fixtureKey });
    cookie = auth.headers.get('set-cookie')!.split(';', 1)[0]!;
    return end;
  };

  let pgid = 0;
  t.after(() => { if (pgid > 1) try { process.kill(-pgid, 'SIGKILL'); } catch {} });

  let end = await boot();
  const normalRes = await (await post('/api/agent/new', { type: 'ensure_session', harness: 'pi', cwd: ws })).json() as { sessionId: string };
  await post(`/api/agent/${normalRes.sessionId}`, { type: 'prompt', message: 'browser-queue' });
  const draftRes = await (await post('/api/settings/agents', { action: 'draft' })).json() as { saved: string };
  await post('/api/settings/agents', { action: 'draft-change', id: draftRes.saved, change: { name: '真机崩溃测试' } });
  await post('/api/settings/agents', { action: 'draft-change', id: draftRes.saved, change: { prompt: '执行后台命令。' } });
  const tryRes = await (await post('/api/agent/new', {
    type: 'ensure_session',
    tryout: { kind: 'agent', id: draftRes.saved },
    cwd: ws,
  })).json() as { sessionId: string };
  await post(`/api/agent/${tryRes.sessionId}`, { type: 'prompt', message: 'browser-queue' });

  await eventually(() => assert.equal(existsSync(bgInfoFile), true, 'Pi wrapper must spawn real background process group'));
  const bgInfo = JSON.parse(await readFile(bgInfoFile, 'utf8')) as { sessionId: string; pgid: number; taskDir: string };
  pgid = bgInfo.pgid;
  assert.equal(bgInfo.sessionId, tryRes.sessionId);
  assert.equal(await groupEmpty(pgid), false);
  assert.equal(existsSync(join(state, 'sessions', tryRes.sessionId, 'meta.json')), true);

  const sent = spawnSync(
    join(current, 'bin/pf'),
    ['--json', 'msg', 'send', '--to', `agent:${normalRes.sessionId}@localhost`, '--text', 'wake-after-crash'],
    { cwd: ws, env: { ...env, PF_STATION_SESSION: normalRes.sessionId }, encoding: 'utf8' },
  );
  assert.equal(sent.status, 0, sent.stderr);
  assert.equal((JSON.parse(sent.stdout) as { state: string }).state, 'pending');
  await end('SIGKILL');
  assert.equal(await groupEmpty(pgid), false, 'background process group survives station SIGKILL');
  Object.assign(env, { PF_TRYOUT_BOOT: '2' });
  end = await boot();
  await eventually(() => assert.equal(existsSync(orderFile), true, 'catchUp must wake ordinary session on restart'));
  assert.deepEqual(JSON.parse(await readFile(orderFile, 'utf8')), { tryoutExists: false, bgAlive: false });
  assert.equal(await groupEmpty(pgid), true);
  assert.equal(existsSync(join(home, '.pi', 'agent', 'polyforge', 'bg-tasks', tryRes.sessionId)), false);
  await end();
});
