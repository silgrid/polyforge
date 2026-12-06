// carries: apps/workstation/service/container-network.ts, apps/workstation/service/host-health.ts, apps/workstation/service/station.ts
// 健康检查 › 容器网络: one try through the engine's API on its socket (a fake engine here) — an empty image, a temporary
// bridge network and a container publishing 127.0.0.1::9 — then all of it goes, leftovers of an earlier try first. A
// start the kernel cannot NAT (Kiri's words when nft_masq is missing) is 需要处理 with the kernel facts and the command
// to run as root (Linux) or the app's update (Mac); an engine that cannot import is tried with the network alone (提醒);
// anything else is 提醒 with the engine's words.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { brokenNetwork, dockerApi, kernelFacts, loadModulesCommand, networkFailure, probeContainerNetwork } from '../container-network.ts';

const unix = { skip: process.platform === 'win32' && 'needs a unix socket', timeout: 30_000 };
const kiriNoMasq = 'network: No such file or directory (os error 2)';

type Fault = Partial<Record<'import' | 'network' | 'create' | 'start', { status: number; message: string }>>;
/** A step where the engine takes the call (and makes the object) but never answers: the try is cancelled there. */
type Hang = 'create' | 'start';

/** A fake engine on a unix socket: its objects by name, every call it saw, and the faults it answers with. */
async function fakeEngine(t: TestContext, fault: Fault = {}, leftovers = false, hang?: Hang) {
  const root = await mkdtemp(join(tmpdir(), 'pf-net-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const socket = join(root, 'docker.sock');
  const seen: string[] = [];
  const images = new Set<string>(leftovers ? ['pf-health-probe-image:old', 'busybox:latest'] : ['busybox:latest']);
  const networks = new Set<string>(leftovers ? ['pf-health-probe-old', 'bridge'] : ['bridge']);
  const containers = new Map<string, string>(leftovers ? [['id-old', 'pf-health-probe-old'], ['id-user', 'mine']] : [['id-user', 'mine']]);
  const server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('latin1').on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url!, 'http://engine');
      seen.push(`${req.method} ${url.pathname}`);
      const answer = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      const refuse = (key: keyof Fault) => fault[key] && (answer(fault[key].status, { message: fault[key].message }), true);
      const path = url.pathname;
      if (req.method === 'GET' && path === '/containers/json') return answer(200, [...containers].map(([Id, name]) => ({ Id, Names: [`/${name}`] })));
      if (req.method === 'GET' && path === '/networks') return answer(200, [...networks].map(Name => ({ Name })));
      if (req.method === 'GET' && path === '/images/json') return answer(200, [...images].map(tag => ({ RepoTags: [tag] })));
      if (req.method === 'POST' && path === '/images/create') {
        if (refuse('import')) return;
        assert.equal(raw.length, 1024);
        assert.equal(req.headers['content-type'], 'application/x-tar');
        images.add(`${url.searchParams.get('repo')}:${url.searchParams.get('tag')}`);
        return answer(200, { status: 'sha256:x' });
      }
      if (req.method === 'POST' && path === '/networks/create') {
        if (refuse('network')) return;
        networks.add((JSON.parse(raw) as { Name: string }).Name);
        return answer(201, { Id: 'n' });
      }
      if (req.method === 'POST' && path === '/containers/create') {
        if (refuse('create')) return;
        const body = JSON.parse(raw) as { Image: string; HostConfig: { NetworkMode: string; PortBindings: unknown } };
        assert.ok(images.has(body.Image), body.Image);
        assert.ok(networks.has(body.HostConfig.NetworkMode));
        assert.deepEqual(body.HostConfig.PortBindings, { '9/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }] });
        containers.set(`id-${containers.size}`, url.searchParams.get('name')!);
        if (hang === 'create') return;
        return answer(201, { Id: 'c' });
      }
      if (req.method === 'POST' && /^\/containers\/[^/]+\/start$/.test(path)) {
        if (refuse('start')) return;
        if (hang === 'start') return;
        return res.writeHead(204).end();
      }
      if (req.method === 'DELETE' && path.startsWith('/containers/')) {
        const key = decodeURIComponent(path.slice('/containers/'.length));
        for (const [id, name] of containers) if (id === key || name === key) containers.delete(id);
        return res.writeHead(204).end();
      }
      if (req.method === 'DELETE' && path.startsWith('/networks/')) {
        networks.delete(decodeURIComponent(path.slice('/networks/'.length)));
        return res.writeHead(204).end();
      }
      if (req.method === 'DELETE' && path.startsWith('/images/')) {
        images.delete(decodeURIComponent(path.slice('/images/'.length)));
        return answer(200, []);
      }
      answer(404, { message: 'page not found' });
    });
  });
  // A hung call is left open until the client gives up on it; the server closes it at the end.
  t.after(() => server.closeAllConnections());
  server.listen(socket);
  await once(server, 'listening');
  t.after(() => new Promise<void>(done => server.close(() => done())));
  const proc = join(root, 'proc');
  mkdirSync(join(proc, 'sys', 'kernel'), { recursive: true });
  const kernel = (modules: string, modprobe: string) => {
    writeFileSync(join(proc, 'modules'), modules);
    writeFileSync(join(proc, 'sys', 'kernel', 'modprobe'), modprobe);
  };
  kernel('nf_tables 389120 2 nft_chain_nat, Live 0x0\nnft_chain_nat 12288 4 - Live 0x0\n', '\n');
  const left = () => ({ images: [...images].sort(), networks: [...networks].sort(), containers: [...containers.values()].sort() });
  return { call: dockerApi(socket, 5_000), seen, proc, kernel, left };
}

const signal = () => new AbortController().signal;

test('a bridge network and a published port that start pass; the try and an earlier try\'s leftovers go', unix, async t => {
  const engine = await fakeEngine(t, {}, true);
  const row = await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc });
  assert.deepEqual(row, { status: 'pass', summary: '容器的 bridge 网络和端口映射（-p）可用。' });
  // Only the probe's own names went: the user's container, network and image stay.
  assert.deepEqual(engine.left(), { images: ['busybox:latest'], networks: ['bridge'], containers: ['mine'] });
  const order = engine.seen.filter(call => call.startsWith('POST'));
  assert.deepEqual(order, ['POST /images/create', 'POST /networks/create', 'POST /containers/create', 'POST /containers/pf-health-probe-' +
    order[3]!.split('pf-health-probe-')[1]]);
  assert.match(order[3]!, /^POST \/containers\/pf-health-probe-[0-9a-f]{8}\/start$/);
});

test('a start the kernel cannot NAT is 需要处理: why, and the command to run as root (Linux) or the app\'s update (Mac)', unix, async t => {
  const engine = await fakeEngine(t, { start: { status: 500, message: kiriNoMasq } });
  const linux = await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc });
  assert.deepEqual(linux, { status: 'fail', command: loadModulesCommand, detail: kiriNoMasq,
    summary: '容器的 bridge 网络和端口映射（-p）用不了：内核没有载入 nft_masq，也关闭了模块的自动加载。只有 --network host 和 none 能用。' +
      '在运行此主机的 Linux 服务器上以 root 执行下面的命令（同时写进 /etc/modules-load.d/，重启后仍生效），然后重新检查。' });
  assert.equal(loadModulesCommand, "modprobe nft_masq nft_nat && printf 'nft_masq\\nnft_nat\\n' > /etc/modules-load.d/polyforge-kiri.conf");
  // Nothing is left behind after a failure either.
  assert.deepEqual(engine.left(), { images: ['busybox:latest'], networks: ['bridge'], containers: ['mine'] });
  const mac = await probeContainerNetwork({ call: engine.call, platform: 'mac', signal: signal(), proc: engine.proc });
  assert.equal(mac.status, 'fail');
  assert.equal(mac.command, undefined);
  assert.match(mac.summary, /此 Mac 应用内置的 Linux 内核缺少 nftables 的 NAT 支持。只有 --network host 和 none 能用；请更新应用。$/);
  // Loaded, or with autoload on, the sentence says what is known.
  engine.kernel('nft_masq 12288 2 - Live 0x0\n', '\n');
  assert.match((await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc })).summary,
    /用不了：容器引擎配不上 NAT 规则。/);
  engine.kernel('nf_tables 1 0 - Live 0x0\n', '/sbin/modprobe\n');
  assert.match((await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc })).summary,
    /用不了：内核没有载入 nft_masq。/);
});

test('an engine that cannot import is tried with the network alone (提醒); a network it cannot build is 需要处理', unix, async t => {
  const engine = await fakeEngine(t, { import: { status: 500, message: 'not implemented' } });
  assert.deepEqual(await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc }),
    { status: 'warn', summary: '容器的 bridge 网络能建，但端口映射（-p）没能检查：容器引擎不能导入空镜像。', detail: 'not implemented' });
  assert.ok(!engine.seen.includes('POST /containers/create'));
  const broken = await fakeEngine(t, { import: { status: 500, message: 'not implemented' }, network: { status: 500, message: kiriNoMasq } });
  const row = await probeContainerNetwork({ call: broken.call, platform: 'linux', signal: signal(), proc: broken.proc });
  assert.deepEqual([row.status, row.command], ['fail', loadModulesCommand]);
});

test('anything else is 提醒 with the engine\'s words; an engine that does not answer too', unix, async t => {
  const engine = await fakeEngine(t, { start: { status: 500, message: 'no space left on device' } });
  assert.deepEqual(await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc }),
    { status: 'warn', summary: '容器网络没能检查：启动临时容器没有成功，见原文。', detail: 'no space left on device' });
  const busy = await fakeEngine(t, { start: { status: 500, message: 'Bind for 127.0.0.1:9 failed: port is already allocated' } });
  assert.equal((await probeContainerNetwork({ call: busy.call, platform: 'linux', signal: signal(), proc: busy.proc })).status, 'warn');
  const gone = await probeContainerNetwork({ call: dockerApi(join(tmpdir(), 'pf-net-none', 'docker.sock'), 1_000), platform: 'linux',
    signal: signal() });
  assert.deepEqual([gone.status, gone.summary], ['warn', '容器网络没能检查：容器引擎没有回答。']);
});

test('a try cancelled while the engine has not answered throws the cancel and still leaves nothing behind', unix, async t => {
  for (const step of ['create', 'start'] as const) {
    const engine = await fakeEngine(t, {}, false, step);
    const controller = new AbortController();
    const tried = probeContainerNetwork({ call: engine.call, platform: 'linux', signal: controller.signal, proc: engine.proc });
    const waiting = step === 'create' ? 'POST /containers/create' : /^POST \/containers\/pf-health-probe-[0-9a-f]{8}\/start$/;
    while (!engine.seen.some(call => typeof waiting === 'string' ? call === waiting : waiting.test(call))) await new Promise(done => setTimeout(done, 5));
    // The engine made the container and the network; the cancel comes before it answers.
    assert.ok(engine.left().containers.some(name => name.startsWith('pf-health-probe-')), step);
    controller.abort();
    await assert.rejects(tried, { name: 'AbortError' }, step);
    assert.deepEqual(engine.left(), { images: ['busybox:latest'], networks: ['bridge'], containers: ['mine'] }, step);
  }
});

test('an engine that fails the start on the empty image\'s missing command has wired the network: pass, not a kernel to fix', unix, async t => {
  const words = 'failed to create task: exec: "/pf-none": stat /pf-none: No such file or directory (os error 2)';
  const engine = await fakeEngine(t, { start: { status: 500, message: words } });
  assert.deepEqual(await probeContainerNetwork({ call: engine.call, platform: 'linux', signal: signal(), proc: engine.proc }),
    { status: 'pass', summary: '容器的 bridge 网络和端口映射（-p）可用。' });
  // An `os error` alone says nothing about the network.
  assert.equal(networkFailure('No such file or directory (os error 2)'), false);
  assert.equal(networkFailure(kiriNoMasq), true);
});

test('the words, the kernel facts and the row are what the page shows', unix, async t => {
  assert.equal(networkFailure(kiriNoMasq), true);
  assert.equal(networkFailure('failed to set up container networking: nft: masquerade'), true);
  assert.equal(networkFailure('Bind for 127.0.0.1:9 failed: port is already allocated'), false);
  assert.equal(networkFailure('no such image'), false);
  const root = await mkdtemp(join(tmpdir(), 'pf-net-proc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await kernelFacts(root), {});
  mkdirSync(join(root, 'sys', 'kernel'), { recursive: true });
  writeFileSync(join(root, 'modules'), 'nft_masq 12288 2 - Live 0x0\n');
  writeFileSync(join(root, 'sys', 'kernel', 'modprobe'), '/sbin/modprobe\n');
  assert.deepEqual(await kernelFacts(root), { masq: true, autoload: true });
  assert.equal(brokenNetwork('linux', {}, 'x').summary.includes('容器引擎配不上 NAT 规则'), true);
});
