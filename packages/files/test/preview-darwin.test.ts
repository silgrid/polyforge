// carries: packages/files/src/preview.ts
// 端口 and 预览 on a Mac, from recorded lsof output.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createPreview, parseLsof } from '../src/preview.ts';

const uid = 501;
const listening = [
  'p812', 'crapportd', 'u501', 'f8', 'n*:49152', 'f9', 'n*:49152',
  `p${process.pid}`, 'cnode', 'u501', 'f21', 'n127.0.0.1:43117',
  'p4242', 'cnode', 'u501', 'f23', 'n*:5173', 'f25', 'n[::1]:24678',
  'p4243', 'cPython', 'u501', 'f3', 'n127.0.0.1:8000',
  'p4244', 'cCode\\x20Helper', 'u501', 'f40', 'n127.0.0.1:52011',
  'p77', 'chttpd', 'u0', 'f4', 'n*:8080', 'f5', 'n*:80',
  'p4245', 'cpolyforge', 'u501', 'f6', 'n127.0.0.1:8420', '',
].join('\n');
const folders = ['p4242', 'fcwd', 'n/Users/me/work/demo/app', 'p4243', 'fcwd', 'n/Users/me/\\xe9\\xa1\\xb9\\xe7\\x9b\\xae', ''].join('\n');

function mac(t: TestContext) {
  t.mock.property(process, 'platform', 'darwin');
  const calls: string[][] = [];
  const preview = createPreview({ denied: [8420], workspace: '/Users/me/work', home: '/Users/me', uid,
    proc: '/nonexistent', lsof: async args => { calls.push(args); return args.includes('cwd') ? folders : listening; } });
  return { preview, calls };
}

test('the sockets lsof lists: port, address, user and process; a wildcard stands for both families', () => {
  assert.deepEqual(parseLsof(['p4242', 'cnode', 'u501', 'f23', 'n*:5173', 'f25', 'n[::1]:24678', 'f26', 'n[fe80::1]:7000',
    'p4243', 'cPython', 'u502', 'f3', 'n127.0.0.1:8000', 'f4', 'nsomething else', ''].join('\n')), [
    { port: 5173, address: '::', uid: 501, inode: '4242', command: 'node' },
    { port: 24678, address: '::1', uid: 501, inode: '4242', command: 'node' },
    { port: 7000, address: 'fe80::1', uid: 501, inode: '4242', command: 'node' },
    { port: 8000, address: '127.0.0.1', uid: 502, inode: '4243', command: 'Python' },
  ]);
});

test('a Mac lists the user\'s ports with their command and folder', async t => {
  const { preview, calls } = mac(t);
  const row = (port: number, process: string, cwd: string | null) => ({ port, process, cwd, owner: null });
  assert.deepEqual(await preview.ports(), [
    row(5173, 'node', 'demo/app'), row(8000, 'Python', '~/项目'), row(24678, 'node', 'demo/app'),
    row(49152, 'rapportd', null), row(52011, 'Code Helper', null),
  ]);
  assert.deepEqual(calls, [
    ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcun'],
    ['-a', '-d', 'cwd', '-p', '4242,4243,812,4244', '-F', 'pn'],
  ]);
});

test('a Mac previews neither the host\'s own ports, nor another user\'s, nor one nobody listens on', async t => {
  const { preview, calls } = mac(t);
  assert.deepEqual(await preview.check(5173), { ok: true, addresses: ['::1', '127.0.0.1'] });
  assert.deepEqual(await preview.check(8000), { ok: true, addresses: ['127.0.0.1'] });
  assert.deepEqual(await preview.check(43117), { ok: false, status: 403, reason: 'host' });
  assert.deepEqual(await preview.check(8420), { ok: false, status: 403, reason: 'host' });
  assert.deepEqual(await preview.check(8080), { ok: false, status: 403, reason: 'user' });
  assert.equal(calls.length, 1, 'one listing serves a second of checks');
  assert.deepEqual(await preview.check(5999), { ok: false, status: 404, reason: 'closed' });
});

test('checks that find the table stale at once share one lsof', async t => {
  const { preview, calls } = mac(t);
  await preview.check(5173);
  const now = performance.now();
  t.mock.method(performance, 'now', () => now + 5_000);
  await Promise.all([5173, 8000, 24678].map(port => preview.check(port)));
  assert.equal(calls.length, 2);
});
