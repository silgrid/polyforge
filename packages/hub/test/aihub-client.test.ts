import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Socket } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { httpHub } from '../../../test/ts/http-hub.mts';
import { AihubClient, AihubError, AihubTransportError, LeaseJournal } from '../src/aihub/index.ts';
import { canonical, privateKeyFromSeed, publicKeyRaw } from '../src/machinesign/index.ts';
import { createPublicKey, verify as edVerify, type KeyObject } from 'node:crypto';
import { pathBytes, query, queryPart, segment, target } from '../src/aihub/target.ts';
import {
  attachIdentity,
  buildClientOptions,
  createCaptureServer,
  registerAihubClientContract,
  type ContractFixture,
} from '../../../test/ts/aihub-client-contract.mts';

const publicKey = (key: KeyObject): KeyObject =>
  createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicKeyRaw(key)]), format: 'der', type: 'spki' });


test('status-only writes ignore successful bodies but still reject typed errors', async () => {
  let status = 200;
  const client = new AihubClient('http://hub.invalid', 'k', { transport: { async send() {
    const body = status === 200 ? 'accepted' : '{"code":"CORE-409","detail":"stale"}';
    return { status, headers: {}, body: Buffer.from(body) };
  } } });
  await client.patchWorkItem('p#1', {}, { discard: true });
  await client.addComment('p#1', { body: 'ask' }, { discard: true });
  await client.addDependency('p#2', 'p#1', 'blocks', { discard: true });
  await assert.rejects(client.patchWorkItem('p#1', {}));
  status = 409;
  await assert.rejects(client.patchWorkItem('p#1', {}, { discard: true }), { code: 'CORE-409', detail: 'stale' });
});

const contractCap = createCaptureServer();
let httpFixture: ContractFixture;
test.before(async () => {
  await new Promise<void>((res) => contractCap.server.listen(0, '127.0.0.1', res));
  const port = (contractCap.server.address() as { port: number }).port;
  contractCap.origin = `http://127.0.0.1:${port}`;
  contractCap.originAlt = `http://localhost:${port}`;
  httpFixture = {
    get origin() {
      return contractCap.origin;
    },
    get originAlt() {
      return contractCap.originAlt;
    },
    reset: (r) => contractCap.reset(r),
    recorded: () => contractCap.recorded(),
    remaining: () => contractCap.remaining(),
    client(cfg = {}) {
      const { apiKey, basePath, opts } = buildClientOptions(cfg);
      return attachIdentity(httpHub(contractCap.origin + basePath, apiKey, opts), cfg);
    },
  };
});
test.after(() => contractCap.close());

registerAihubClientContract(test, () => httpFixture);

test('request targets preserve path/query escaping, unescaping errors, sorted params, and raw requestURI', () => {
  const urlCases: Array<[string, string, string, Buffer | null]> = [
    ['', '', '', Buffer.alloc(0)],
    ['abc', 'abc', 'abc', Buffer.from('abc')],
    ['task#1', 'task%231', 'task%231', Buffer.from('task#1')],
    ['workbench%231', 'workbench%25231', 'workbench%25231', Buffer.from('workbench#1')],
    ['a b', 'a%20b', 'a+b', Buffer.from('a b')],
    ['a+b', 'a+b', 'a%2Bb', Buffer.from('a+b')],
    ['a%2Bb', 'a%252Bb', 'a%252Bb', Buffer.from('a+b')],
    ['a/b', 'a%2Fb', 'a%2Fb', Buffer.from('a/b')],
    ['a;b,c?d', 'a%3Bb%2Cc%3Fd', 'a%3Bb%2Cc%3Fd', Buffer.from('a;b,c?d')],
    ['a:b@c$d&e=f', 'a:b@c$d&e=f', 'a%3Ab%40c%24d%26e%3Df', Buffer.from('a:b@c$d&e=f')],
    ['~-_.', '~-_.', '~-_.', Buffer.from('~-_.')],
    ["!*'()", '%21%2A%27%28%29', '%21%2A%27%28%29', Buffer.from("!*'()")],
    ['%', '%25', '%25', null],
    ['%z', '%25z', '%25z', null],
    ['%zz', '%25zz', '%25zz', null],
    ['%2', '%252', '%252', null],
    ['%2g', '%252g', '%252g', null],
    ['%25', '%2525', '%2525', Buffer.from('%')],
    ['%ff%FE', '%25ff%25FE', '%25ff%25FE', Buffer.from([0xff, 0xfe])],
    ['%E4%B8%AD', '%25E4%25B8%25AD', '%25E4%25B8%25AD', Buffer.from('中')],
    ['中文', '%E4%B8%AD%E6%96%87', '%E4%B8%AD%E6%96%87', Buffer.from('中文')],
    ['😀', '%F0%9F%98%80', '%F0%9F%98%80', Buffer.from('😀')],
    ['\x7f', '%7F', '%7F', Buffer.from([0x7f])],
    ['\x00', '%00', '%00', Buffer.from([0x00])],
    ['a%20b+c', 'a%2520b+c', 'a%2520b%2Bc', Buffer.from('a b+c')],
    ['[]{}|\\^`"<>', '%5B%5D%7B%7D%7C%5C%5E%60%22%3C%3E', '%5B%5D%7B%7D%7C%5C%5E%60%22%3C%3E', Buffer.from('[]{}|\\^`"<>')],
    ['é%C3%A9', '%C3%A9%25C3%25A9', '%C3%A9%25C3%25A9', Buffer.from('éé')],
    ['100%', '100%25', '100%25', null],
    ['%%31', '%25%2531', '%25%2531', null],
  ];
  for (const [input, wantPath, wantQuery, wantBytes] of urlCases) {
    assert.equal(segment(input), wantPath);
    assert.equal(queryPart(input), wantQuery);
    if (wantBytes === null) assert.throws(() => pathBytes(input));
    else assert.ok(pathBytes(input).equals(wantBytes));
  }
  const valuesCases: Array<[Array<[string, string]>, string]> = [
    [[], ''],
    [[['b', '2'], ['a', '1'], ['b', '1']], 'a=1&b=2&b=1'],
    [[['q', 'a b&c=d'], ['é', 'ü'], ['', 'empty key'], ['k', '']], '=empty+key&k=&q=a+b%26c%3Dd&%C3%A9=%C3%BC'],
    [[['attr', 'z'], ['Attr', 'y'], ['attr', 'a'], ['_', '+']], 'Attr=y&_=%2B&attr=z&attr=a'],
  ];
  for (const [pairs, want] of valuesCases) {
    assert.equal(query(new URLSearchParams(pairs)), want);
  }
  for (const uri of ['/a/../b?', '/a/%2e%2e/b?x=1', "/a?q=a'b"]) {
    assert.equal(target('https://fixture.invalid' + uri).requestURI, uri);
  }
});

test('aihub client: lease journal handles fresh, empty, whitespace, null, corrupt, foreign, and compact files', async () => {
  const roots: string[] = [];
  const makeJournal = (initial?: string) => {
    const dir = mkdtempSync(join(tmpdir(), 'pf-lease-journal-'));
    roots.push(dir);
    const path = join(dir, 'sub', 'lease-journal.json');
    if (initial !== undefined) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, initial, { mode: 0o600 });
    }
    return { path, journal: new LeaseJournal(path) };
  };
  try {
    const fresh = makeJournal();
    assert.deepEqual(await fresh.journal.entries(), []);
    assert.equal(existsSync(fresh.path), false);
    await fresh.journal.add({ request_id: 'req_1', kind: 'landing', key: 'polyforge@main', work_item: 'wi_1', cycle: 'c1' });
    assert.equal(statSync(fresh.path).mode & 0o777, 0o600);
    await fresh.journal.add({ request_id: 'req_2', kind: 'landing', key: 'k <&>', work_item: 'wi_2' });
    await fresh.journal.add({ request_id: 'req_1', kind: 'landing', key: 'polyforge@main', work_item: 'wi_1', cycle: 'c2' });
    assert.deepEqual(await fresh.journal.entries(), [
      { request_id: 'req_1', kind: 'landing', key: 'polyforge@main', work_item: 'wi_1', cycle: 'c2' },
      { request_id: 'req_2', kind: 'landing', key: 'k <&>', work_item: 'wi_2' },
    ]);
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(fresh.path, 'utf8'))[1], 'cycle'), false);
    await fresh.journal.remove('req_2');
    const keptEntry = [{ request_id: 'req_1', kind: 'landing', key: 'polyforge@main', work_item: 'wi_1', cycle: 'c2' }];
    assert.deepEqual(await fresh.journal.entries(), keptEntry);
    await fresh.journal.remove('unknown');
    assert.deepEqual(await fresh.journal.entries(), keptEntry);
    assert.deepEqual(JSON.parse(readFileSync(fresh.path, 'utf8')), keptEntry);
    await assert.rejects(fresh.journal.add({ request_id: '  ', kind: 'landing', key: 'k', work_item: 'wi' }));
    assert.deepEqual(await fresh.journal.entries(), keptEntry);
    await assert.rejects(fresh.journal.add({ request_id: '', kind: 'landing', key: 'k', work_item: 'wi' }));
    assert.deepEqual(await fresh.journal.entries(), keptEntry);
    assert.deepEqual(JSON.parse(readFileSync(fresh.path, 'utf8')), keptEntry);
    await fresh.journal.remove('req_1');
    assert.equal(readFileSync(fresh.path, 'utf8'), '[]\n');
    assert.deepEqual(await fresh.journal.entries(), []);

    for (const initial of ['', ' \n\t', 'null']) {
      const s = makeJournal(initial);
      assert.deepEqual(await s.journal.entries(), []);
      if (initial === ' \n\t') {
        await s.journal.remove('x');
        assert.equal(readFileSync(s.path, 'utf8'), '[]\n');
      } else {
        await s.journal.add({ request_id: 'r', kind: 'k', key: 'k', work_item: 'w' });
        assert.equal(statSync(s.path).mode & 0o777, 0o600);
        assert.equal((await s.journal.entries())[0]?.request_id, 'r');
      }
    }

    const corrupt = makeJournal('[{');
    await assert.rejects(corrupt.journal.entries());
    await assert.rejects(corrupt.journal.add({ request_id: 'r', kind: 'k', key: 'k', work_item: 'w' }));
    await assert.rejects(corrupt.journal.remove('r'));
    assert.equal(readFileSync(corrupt.path, 'utf8'), '[{');

    const foreign = makeJournal('{"a":1}');
    await assert.rejects(foreign.journal.entries());

    const compact = makeJournal('[{"request_id":"r1","kind":"k","key":"x","work_item":"w","extra":1}]');
    assert.deepEqual(await compact.journal.entries(), [{ request_id: 'r1', kind: 'k', key: 'x', work_item: 'w' }]);
    await compact.journal.add({ request_id: 'r2', kind: 'k', key: 'y', work_item: 'w', cycle: 'c' });
    const parsed = JSON.parse(readFileSync(compact.path, 'utf8'));
    assert.deepEqual(parsed, [
      { request_id: 'r1', kind: 'k', key: 'x', work_item: 'w' },
      { request_id: 'r2', kind: 'k', key: 'y', work_item: 'w', cycle: 'c' },
    ]);
  } finally {
    for (const d of roots) rmSync(d, { recursive: true, force: true });
  }
});

test('aihub client: listMessages keeps bigint cursors exact', async () => {
  const uris: string[] = [];
  const client = new AihubClient('http://hub.invalid', 'k', { transport: { async send(x: { requestURI: string }) {
    uris.push(x.requestURI);
    return { status: 200, headers: {}, body: Buffer.from('{"messages":[]}') };
  } } });
  const max = (1n << 63n) - 1n;
  await client.listMessages('conv/a b', max, 9n, 20);
  await client.listMessages('conv_1', 0, -1n, 0);
  await client.listMessages('conv_1', 3, 9, 20);
  assert.deepEqual(uris, [
    '/api/v1/conversations/conv%2Fa%20b/messages?after=9223372036854775807&before=9&limit=20',
    '/api/v1/conversations/conv_1/messages',
    '/api/v1/conversations/conv_1/messages?after=3&before=9&limit=20',
  ]);
});

async function rawServer(handler: (sock: Socket) => void): Promise<{ origin: string; close: () => Promise<void> }> {
  const socks = new Set<Socket>();
  const srv = createServer((s) => {
    socks.add(s);
    s.on('error', () => {});
    let seen = '';
    s.on('data', (d) => {
      seen += d.toString('latin1');
      if (seen.includes('\r\n\r\n')) {
        seen = '';
        handler(s);
      }
    });
  });
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  return {
    origin: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
    close: async () => {
      for (const s of socks) s.destroy();
      await new Promise((res) => srv.close(res));
    },
  };
}

test('aihub client: a body over 32 MiB is cut at 32 MiB, as Go’s LimitReader cuts it', async () => {
  const big = Buffer.alloc((32 << 20) + 10, 0x61);
  const srv = await rawServer((s) => s.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/markdown\r\nContent-Length: ${big.length}\r\n\r\n`), big])));
  try {
    const got = await httpHub(srv.origin, 'k').getMemoryContent('m');
    assert.equal(got.length, 32 << 20);
  } finally {
    await srv.close();
  }
});

test('aihub client: a gzip body is cut at 32 MiB decompressed', async () => {
  const gz = gzipSync(Buffer.alloc((32 << 20) + 5, 0x62));
  const srv = await rawServer((s) => s.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: text/markdown\r\nContent-Encoding: gzip\r\nContent-Length: ${gz.length}\r\n\r\n`), gz])));
  try {
    const got = await httpHub(srv.origin, 'k').getMemoryContent('m');
    assert.equal(got.length, 32 << 20);
  } finally {
    await srv.close();
  }
});

test('aihub client: the client timeout bounds the whole call', async () => {
  const srv = await rawServer(() => {});
  try {
    const c = httpHub(srv.origin, 'k', { timeoutMs: 200 });
    const t0 = Date.now();
    await assert.rejects(c.me(), (e: unknown) => e instanceof AihubTransportError && e.message === `Get "${srv.origin}/api/v1/me": timed out waiting for the AIHub`);
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    await srv.close();
  }
});

test('aihub client: a refused connection is a transport error naming the call', async () => {
  const srv = await rawServer(() => {});
  const origin = srv.origin;
  await srv.close();
  await assert.rejects(httpHub(origin, 'k').cancelWorkItem('p#1'), (e: unknown) => e instanceof AihubTransportError && e.message.startsWith(`Post "${origin}/api/v1/work-items/p%231/cancel": `));
});

test('aihub client: a caller’s abort ends the call', async () => {
  const srv = await rawServer(() => {});
  try {
    const ac = new AbortController();
    const p = httpHub(srv.origin, 'k').doRaw('GET', '/api/v1/x', null, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(p, AihubTransportError);
    const ac2 = new AbortController();
    const list = httpHub(srv.origin, 'k').listMessages('conv_1', 0, 0, 0, { signal: ac2.signal });
    setTimeout(() => ac2.abort(), 50);
    await assert.rejects(list, AihubTransportError);
  } finally {
    await srv.close();
  }
});

test('aihub client: two identical signed requests in one second carry their own nonce and signature', { timeout: 10_000 }, async () => {
  const sent: { headers: Map<string, string>; body: Buffer | null; uri: string; method: string }[] = [];
  const transport = {
    async send(x: { method: string; requestURI: string; headers: string[]; body: Buffer | null }) {
      const headers = new Map<string, string>();
      for (let i = 0; i < x.headers.length; i += 2) headers.set(x.headers[i]!.toLowerCase(), x.headers[i + 1]!);
      sent.push({ headers, body: x.body, uri: x.requestURI, method: x.method });
      return { status: 200, headers: { 'content-type': ['application/json'] }, body: Buffer.from('{}') };
    },
  };
  const key = privateKeyFromSeed(Buffer.alloc(32, 7));
  const c = new AihubClient('http://hub.invalid', 'k', { transport, now: () => 1_764_800_000_250 });
  c.setMachineIdentity('m1', key);
  await c.createWorkItemStamped({ goal: 'same' }, 'butler');
  await c.createWorkItemStamped({ goal: 'same' }, 'butler');
  await c.forward('POST', '/api/v1/work-items?x=1', Buffer.from('{"goal":"same"}'), 'application/json', { sign: true });
  await c.forward('POST', '/api/v1/work-items?x=1', Buffer.from('{"goal":"same"}'), 'application/json', { sign: true });
  assert.equal(sent.length, 4);
  const pub = publicKey(key);
  for (const r of sent) {
    assert.equal(r.headers.get('x-pf-timestamp'), '1764800000');
    const nonce = r.headers.get('x-pf-nonce') ?? '';
    assert.match(nonce, /^[0-9a-f]{32}$/);
    const msg = canonical(r.method, '/api/v1/work-items', r.body, 1_764_800_000n, 'm1', nonce);
    assert.ok(edVerify(null, msg, pub, Buffer.from(r.headers.get('x-pf-signature') ?? '', 'hex')), 'the signature covers the nonce');
  }
  assert.equal(new Set(sent.map((r) => r.headers.get('x-pf-nonce'))).size, 4, 'every request draws its own nonce');
  assert.equal(new Set(sent.map((r) => r.headers.get('x-pf-signature'))).size, 4, 'same second, same bytes, different signatures');
});

test('an AUTH-401 for an unregistered machine asks for a heartbeat; other refusals do not', async () => {
  let status = 401;
  let body = '{"code":"AUTH-401","detail":"machine m-1 is not registered"}';
  const client = new AihubClient('http://hub.invalid', 'k', { transport: { async send() {
    return { status, headers: {}, body: Buffer.from(body) };
  } } });
  let asked = 0;
  client.onMachineNotRegistered = () => { asked++; };
  await assert.rejects(client.getWorkItem('p#1'), { code: 'AUTH-401', detail: 'machine m-1 is not registered' });
  assert.equal(asked, 1);
  body = '{"code":"AUTH-401","detail":"machine m-1 has no bound public key"}';
  await assert.rejects(client.getWorkItem('p#1'), { code: 'AUTH-401' });
  assert.equal(asked, 1, 'another 401 does not ask');
  status = 403;
  body = '{"code":"AUTH-403","detail":"machine m-1 is not registered"}';
  await assert.rejects(client.getWorkItem('p#1'), { code: 'AUTH-403' });
  assert.equal(asked, 1, 'only AUTH-401 asks');
  status = 401;
  body = '{"code":"AUTH-401","detail":"machine m-1 is not registered"}';
  const answer = await client.forward('GET', '/api/v1/projects', null, 'application/json');
  assert.equal(answer.status, 401);
  assert.equal(asked, 2, 'a forwarded refusal asks too');
});

test('aihub client: images go with a chat message, come back as their bytes and are deleted one by one', async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2 << 20, 0xc3)]);
  const sent: { method: string; uri: string; body: string }[] = [];
  let answer: { status: number; type: string; body: Buffer | string } = { status: 200, type: 'application/json', body: '{"id":"msg_1"}' };
  const c = new AihubClient('http://hub.invalid', 'k', { transport: { async send(x) {
    if (x.signal.aborted) throw x.signal.reason;
    sent.push({ method: x.method, uri: x.requestURI, body: x.body?.toString('utf8') ?? '' });
    return { status: answer.status, headers: { 'content-type': [answer.type] }, body: Buffer.from(answer.body as string) };
  } } });
  await c.sendMessage({ to: 'usr_2', text: '[图片]', images: [{ mime: 'image/png', data: png }, { mime: 'image/gif', data: 'R0lGODlh' }] });
  assert.deepEqual(JSON.parse(sent.pop()!.body), { to: 'usr_2', text: '[图片]',
    images: [{ mime: 'image/png', data: png.toString('base64') }, { mime: 'image/gif', data: 'R0lGODlh' }] });

  answer = { status: 200, type: 'image/png', body: png };
  const image = await c.getMessageImage('msg_1', 'img_1');
  assert.equal(image.mime, 'image/png');
  assert.ok(image.data.equals(png));
  await assert.rejects(c.getMessageImage('msg_1', 'img_1', { signal: AbortSignal.abort() }), AihubTransportError);
  answer = { status: 200, type: 'application/json', body: '{"ok":true}' };
  await c.deleteMessageImage('msg_1', 'img/1');
  assert.deepEqual(sent, [
    { method: 'GET', uri: '/api/v1/messages/msg_1/images/img_1', body: '' },
    { method: 'DELETE', uri: '/api/v1/messages/msg_1/images/img%2F1', body: '' },
  ]);
  answer = { status: 404, type: 'application/json', body: '{"code":"CORE-404","detail":"image img_1 was deleted by its sender","extra":{"reason":"IMAGE_DELETED"}}' };
  await assert.rejects(c.getMessageImage('msg_1', 'img_1'),
    (error: unknown) => error instanceof AihubError && error.code === 'CORE-404' && error.extra?.text === '{"reason":"IMAGE_DELETED"}');
});
