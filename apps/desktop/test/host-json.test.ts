import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '@polyforge/ui/kit/requests';
import { answered, connectionLost, failedText, HostError, hostJsonFrom, hostText, loginFetch, sceneRequest } from '@polyforge/ui/kit/browser';

// Every failure is a HostError in the page's words. A write without an answer may have taken effect: its outcome is
// unknown, never a failure.

type Init = RequestInit & { timeoutMs?: number };
const answering = (answer: (path: string, init: Init) => Response | Promise<Response>) => {
  const sent: { path: string; init: Init }[] = [];
  const send = async (path: string, init: Init = {}) => {
    sent.push({ path, init });
    return answer(path, init);
  };
  return { send, sent };
};
/** Rejects once the request's own signal (its timeout) aborts, as fetch does. */
const silent = (_path: string, init: Init) => new Promise<Response>((_resolve, reject) => {
  const signal = init.timeoutMs === undefined ? init.signal : AbortSignal.any([...init.signal ? [init.signal] : [], AbortSignal.timeout(init.timeoutMs)]);
  signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
});
const failure = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { return error; }
  assert.fail('expected a failure');
};

test('a 502/503/504 without the host\'s JSON reads as the host service out of reach', { timeout: 10_000 }, async () => {
  for (const status of [502, 503, 504]) {
    const { send } = answering(() => new Response('<html>Bad Gateway</html>', { status, headers: { 'content-type': 'text/html' } }));
    const error = await failure(hostJsonFrom(send)('/api/memory'));
    assert.ok(error instanceof HostError);
    assert.equal(error.message, `主机服务暂时连不上（HTTP ${status}，网络波动或主机正在重启），请稍后重试。`);
    assert.deepEqual([error.status, error.outcome], [status, undefined]);
  }
  // The host's own 503 with its reason is the host's answer.
  const { send } = answering(() => Response.json({ error: 'Polyforge 服务未运行。' }, { status: 503 }));
  const own = await failure(hostJsonFrom(send)('/api/settings'));
  assert.ok(own instanceof HostError);
  assert.equal(own.message, 'Polyforge 服务未运行。');
});

test('a write that times out or loses its connection has an unknown outcome, not a failure', { timeout: 10_000 }, async () => {
  const timedOut = await failure(hostJsonFrom(silent)('/api/polyforge/work-items', { method: 'POST', body: { goal: 'g' }, timeoutMs: 30 }));
  assert.ok(timedOut instanceof HostError);
  assert.equal(timedOut.outcome, 'unknown');
  assert.equal(timedOut.status, undefined);
  assert.equal(timedOut.message, hostText.unknown);
  assert.match(timedOut.message, /结果未知/);
  const { send } = answering(() => { throw new TypeError('Failed to fetch'); });
  const reset = await failure(hostJsonFrom(send)('/api/devices/pairing', { method: 'DELETE' }));
  assert.ok(reset instanceof HostError);
  assert.deepEqual([reset.outcome, reset.message], ['unknown', hostText.unknown]);
  // A proxy's 502 for a write: the host may have run it.
  const proxied = answering(() => new Response('', { status: 502 }));
  const lost = await failure(hostJsonFrom(proxied.send)('/api/host/aihub', { method: 'POST', body: { action: 'stop' } }));
  assert.ok(lost instanceof HostError);
  assert.deepEqual([lost.status, lost.outcome, lost.message], [502, 'unknown', hostText.unknown]);
  // The host said it does not know: a 5xx without its reason, or its write outcome 'unknown'.
  for (const answer of [Response.json({}, { status: 500 }), Response.json({ error: '投递超时。', ok: false, outcome: 'unknown' }, { status: 409 })]) {
    const unsure = await failure(hostJsonFrom(answering(() => answer).send)('/api/team-messages', { method: 'POST', body: {} }));
    assert.ok(unsure instanceof HostError);
    assert.equal(unsure.outcome, 'unknown');
  }
});

test('a read without an answer says the host cannot be reached; the caller\'s own abort stays an abort', { timeout: 10_000 }, async () => {
  const { send } = answering(() => { throw new TypeError('Failed to fetch'); });
  const offline = await failure(hostJsonFrom(send)('/api/workspaces'));
  assert.ok(offline instanceof HostError);
  assert.deepEqual([offline.message, offline.status, offline.outcome], [hostText.offline, undefined, undefined]);
  const timedOut = await failure(hostJsonFrom(silent)('/api/workspaces', { timeoutMs: 30 }));
  assert.ok(timedOut instanceof HostError);
  assert.equal(timedOut.message, hostText.offline);
  const controller = new AbortController();
  const read = hostJsonFrom(silent)('/api/workspaces', { signal: controller.signal });
  controller.abort();
  const aborted = await failure(read);
  assert.ok(!(aborted instanceof HostError));
  assert.equal((aborted as Error).name, 'AbortError');
});

test('a lost login the renewal could not restore shows the renewal\'s reason, not a fixed text', { timeout: 10_000 }, async () => {
  const send: typeof fetch = async () => Response.json({ error: '主机登录已失效，请重新登录。', accepted: false }, { status: 401 });
  const reason = '登录已过期，自动重新登录未成功：办公室 Linux 拒绝了保存的密钥。';
  const relogin = async () => { throw new Error(reason); };
  const error = await failure(hostJsonFrom(loginFetch(send, () => relogin))('/api/polyforge/work-items?workspace=w'));
  assert.ok(error instanceof HostError);
  assert.deepEqual([error.status, error.message], [401, reason]);
  // Without a renewal, the host's own words.
  const bare = await failure(hostJsonFrom(loginFetch(send, () => undefined))('/api/memory'));
  assert.ok(bare instanceof HostError);
  assert.equal(bare.message, '主机登录已失效，请重新登录。');
});

test('a refusal keeps the host\'s words, code and detail; a write refused wrote nothing', { timeout: 10_000 }, async () => {
  const { send } = answering(() => Response.json({ ok: false, outcome: 'refused', error: '仓库地址已存在。', code: 'repo-exists',
    detail: 'pf: CORE-409', field: 'url' }, { status: 409 }));
  const refused = await failure(hostJsonFrom(send)('/api/settings/projects', { method: 'POST', body: { kind: 'repo-add' } }));
  assert.ok(refused instanceof HostError);
  assert.deepEqual([refused.message, refused.status, refused.code, refused.detail, refused.outcome, refused.body.field],
    ['仓库地址已存在。', 409, 'repo-exists', 'pf: CORE-409', 'refused', 'url']);
  const plain = await failure(hostJsonFrom(answering(() => new Response('', { status: 404 })).send)('/api/devices'));
  assert.ok(plain instanceof HostError);
  assert.deepEqual([plain.message, plain.status, plain.outcome], ['主机请求失败（HTTP 404）。', 404, undefined]);
  const garbled = await failure(hostJsonFrom(answering(() => new Response('[]', { status: 200 })).send)('/api/devices'));
  assert.ok(garbled instanceof HostError);
  assert.equal(garbled.message, hostText.invalid);
});

test('the request: same-origin login, no redirect, no cache; a body goes as JSON; a request ID as idempotency-key', { timeout: 10_000 }, async () => {
  const { send, sent } = answering(() => Response.json({ ok: true }));
  assert.deepEqual(await hostJsonFrom(send)('/api/settings'), { ok: true });
  await hostJsonFrom(send)('/api/team-messages', { method: 'POST', body: { text: '你好' }, requestId: 'r-1', timeoutMs: 30_000 });
  const [read, write] = sent.map(({ init }) => init);
  assert.deepEqual([read.method, read.credentials, read.redirect, read.cache, read.body], ['GET', 'same-origin', 'error', 'no-store', undefined]);
  assert.deepEqual([write.method, write.body, write.timeoutMs, new Headers(write.headers).get('content-type'), new Headers(write.headers).get('idempotency-key')],
    ['POST', '{"text":"你好"}', 30_000, 'application/json', 'r-1']);
});

test('a scene read without an answer is the connection\'s failure, a write\'s outcome is unknown; the host\'s refusal and an abort stay their own', { timeout: 10_000 }, async t => {
  const real = globalThis.fetch;
  // The page probes a host out of reach until it answers.
  t.after(() => { globalThis.fetch = real; answered(); });
  let answer: () => Response = () => { throw new TypeError('Failed to fetch'); };
  globalThis.fetch = (async () => answer()) as typeof fetch;
  const ask = (method: 'GET' | 'POST', signal?: AbortSignal) => failure(sceneRequest({ face: 'http', method, path: '/api/lanes', signal }));
  const offline = await ask('GET');
  assert.equal(connectionLost(offline), true);
  assert.equal((offline as Error).message, hostText.offline);
  const unsure = async () => {
    const lost = await ask('POST');
    assert.ok(lost instanceof HostError);
    assert.deepEqual([lost.outcome, lost.message, connectionLost(lost)], ['unknown', hostText.unknown, false]);
    assert.equal(failedText('删除失败', lost), hostText.unknown);
  };
  await unsure();
  assert.equal(connectionLost(await ask('GET', AbortSignal.abort())), false);
  answer = () => new Response('<html>Bad Gateway</html>', { status: 502 });
  assert.equal(connectionLost(await ask('GET')), true);
  await unsure();
  answer = () => Response.json({ error: '主机正在更新。', code: 'busy' }, { status: 503 });
  const refused = await ask('GET');
  assert.ok(refused instanceof HttpError);
  assert.deepEqual([refused.message, refused.status, connectionLost(refused)], ['主机正在更新。', 503, false]);
  assert.equal(failedText('删除失败', refused), '删除失败：主机正在更新。');
});
