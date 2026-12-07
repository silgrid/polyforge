// carries: apps/client/src/main/migration.ts (connectSaved, removeKey, saveKit, the channels), apps/client/src/main/migration-pump.ts
// The saved-host key steps run the real install-key.sh / remove-key.sh in /bin/sh behind ssh2's own Server on 127.0.0.1
// (the source's home moved into a temporary directory). The local pump runs against a stand-in Docker CLI (fake-docker
// below: two engines and this Mac's host as directories, with injected drops and slowness) and a stand-in host B; with
// PF_MIGX_DOCKER_TEST=1 the last test runs it against this machine's Docker with two throwaway containers
// (pf286-d29-migx-mac-*) standing for the old engine and Kiri.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
// @ts-expect-error -- ssh2 ships no type declarations.
import ssh2 from 'ssh2';
import { CLIENT_MIGRATION } from '../src/shared/client-app-bridge.ts';
import type { MigrationRelayResult, SshTarget } from '../src/shared/client-app-bridge.ts';
import { KIT_LIMIT, Migrations, registerMigration } from '../src/main/migration.ts';
import { INSTALL_KIT_SCRIPT } from '@polyforge/shared';
import type { MigrationHost, MigrationRegistration } from '../src/main/migration.ts';
import {
  LocalMigration, parseContainers, parsePackages, PS_FORMAT, pumpJob, readSummary, tarFile,
} from '../src/main/migration-pump.ts';
import type { LocalMigrationDeps, PumpJobs } from '../src/main/migration-pump.ts';
import { REFUSED } from '../src/main/remote-install.ts';
import { newEd25519Key, SshStore } from '../src/main/ssh-identity.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pf-migration-main-')));
test.after(() => rmSync(root, { recursive: true, force: true }));
const shown = { id: 'r-00000000000000aa', shown: true };
const hidden = { id: 'r-00000000000000bb', shown: false };
const B = 'r-00000000000000cc';
const SOURCE = 'r-00000000000000dd';
const id = '0123456789abcdef';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// ---- Packages ----

/** One ustar header block (what export-v02.mjs and Docker write for a short name). */
function ustar(name: string, size: number, mtime = 1_764_800_000, type = '0') {
  const block = Buffer.alloc(512);
  block.write(name, 0, 'utf8');
  block.write('0000644\0', 100);
  block.write('0000000\0', 108);
  block.write('0000000\0', 116);
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  block.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136);
  block.write(type, 156);
  block.write('ustar\0' + '00', 257);
  block.fill(' ', 148, 156);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return block;
}
const pad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);
/** A package as export-v02.mjs lays it out: manifest.json first, then a body, gzipped. */
function makePackage(bodyBytes: number) {
  const manifest = Buffer.from(`${JSON.stringify({ format: 'pf-v02-export/1', entries: [{ path: 'files/a', size: bodyBytes }] })}\n`);
  const body = randomBytes(bodyBytes);
  return gzipSync(Buffer.concat([ustar('manifest.json', manifest.length), manifest, pad(manifest.length),
    ustar('files/a', body.length), body, pad(body.length), Buffer.alloc(1024)]), { level: 1 });
}

test('parsing docker ps, the find script\'s lines, a job of B and the head of a package', () => {
  const cid = 'a'.repeat(64);
  const rows = [
    { ID: cid, Names: 'pf-v024-workstation-1', Image: 'ghcr.io/silgrid/polyforge-workstation:v0.2.4', State: 'running', Labels: 'com.docker.compose.project=pf' },
    { ID: 'b'.repeat(64), Names: 'old', Image: 'custom:1', State: 'exited', Labels: 'com.docker.compose.service=workstation,x=y' },
    { ID: 'c'.repeat(64), Names: 'db,alias', Image: 'postgres:16', State: 'running', Labels: '' },
    { ID: 'short', Names: 'bad', Image: 'x', State: 'running' },
  ];
  assert.deepEqual(parseContainers(`${rows.map(row => JSON.stringify(row)).join('\n')}\nnot json\n`), [
    { id: cid, name: 'pf-v024-workstation-1', image: 'ghcr.io/silgrid/polyforge-workstation:v0.2.4', state: 'running', candidate: true },
    { id: 'b'.repeat(64), name: 'old', image: 'custom:1', state: 'exited', candidate: true },
    { id: 'c'.repeat(64), name: 'db', image: 'postgres:16', state: 'running', candidate: false },
  ]);
  const digest = 'd'.repeat(64);
  assert.deepEqual(parsePackages([
    `1234\t1764800000\t${digest}\t/workspace/p/pf-v02-export-1.tar.gz`,
    '99\t1764800001\t\t/root/pf-v02-export-2.tar.gz',
    '5\t1\tnot-a-sha\t/root/pf-v02-export-3.tar.gz',
    'x\t1\t\t/root/pf-v02-export-4.tar.gz', `1\t1\t\t/root/../etc/pf-v02-export-5.tar.gz`, '1\t1\t\trelative.tar.gz', '',
  ].join('\n')), [
    { path: '/workspace/p/pf-v02-export-1.tar.gz', size: 1234, mtime: 1_764_800_000_000, sha256: digest },
    { path: '/root/pf-v02-export-2.tar.gz', size: 99, mtime: 1_764_800_001_000 },
    { path: '/root/pf-v02-export-3.tar.gz', size: 5, mtime: 1000 },
  ]);
  const job = {
    id, status: 'waiting-pump', source: { kind: 'mac-local', container: cid, path: '/workspace/p.tar.gz' }, package: { size: 10 },
    progress: { received: 4 }, partPath: `/workspace/w/v02-import/.part-${id}`,
  };
  assert.deepEqual(pumpJob(job, id), { size: 10, received: 4, partPath: job.partPath });
  for (const bad of [
    { ...job, status: 'importable' }, { ...job, id: 'f'.repeat(16) }, { ...job, source: { kind: 'ssh' } },
    { ...job, partPath: `/workspace/w/v02-import/.part-${'f'.repeat(16)}` }, { ...job, partPath: `/w/../v02-import/.part-${id}` },
    { ...job, partPath: `/w/it's/v02-import/.part-${id}` }, { ...job, progress: { received: -1 } }, { ...job, package: { size: 1.5 } },
  ]) assert.equal(pumpJob(bad, id), undefined, JSON.stringify(bad));
  const pkg = makePackage(1000);
  assert.deepEqual(readSummary(pkg.subarray(0, 4096), false), { summary: {} });
  assert.equal(readSummary(pkg.subarray(0, 30), false), 'more');
  assert.equal(readSummary(pkg.subarray(0, 30), true), 'not-package');
  assert.equal(readSummary(gzipSync(Buffer.concat([ustar('other.json', 2), Buffer.from('{}'), pad(2)])), true), 'not-package');
  const other = Buffer.from('{"format":"pf-v02-export/3"}');
  assert.equal(readSummary(gzipSync(Buffer.concat([ustar('manifest.json', other.length), other, pad(other.length)])), true), 'not-package');
  assert.equal(readSummary(Buffer.from('not gzip at all'), false), 'not-package');
  // A PAX record before the manifest's header (a long name or size) is passed over.
  const pax = Buffer.from('11 path=x\n');
  const doc = Buffer.from('{"format":"pf-v02-export/2","exportId":"e2"}');
  const withPax = gzipSync(Buffer.concat([ustar('PaxHeader', pax.length, undefined, 'x'), pax, pad(pax.length), ustar('manifest.json', doc.length), doc, pad(doc.length)]));
  assert.deepEqual(readSummary(withPax, true), { summary: { exportId: 'e2' } });
});

test('the first file of a tar stream, from an offset, across chunk boundaries and with a PAX size', async () => {
  const content = randomBytes(5000);
  const plain = Buffer.concat([ustar('p.tar.gz', content.length, 1_700_000_000), content, pad(content.length), Buffer.alloc(1024)]);
  const pax = Buffer.from('16 size=5000\n');
  const withPax = Buffer.concat([ustar('PaxHeaders/x', pax.length, 0, 'x'), pax, pad(pax.length), ustar('p.tar.gz', 0), content, pad(content.length)]);
  for (const [label, archive] of [['ustar', plain], ['pax', withPax]] as const) {
    for (const [skip, size] of [[0, 1], [0, 777], [1234, 333], [4999, 512], [5000, 100]]) {
      async function* chunks() { for (let at = 0; at < archive.length; at += size) yield archive.subarray(at, at + size); }
      let header: { size: number; mtime: number } | undefined;
      const out: Buffer[] = [];
      for await (const chunk of tarFile(chunks(), skip, found => { header = found; })) out.push(chunk);
      assert.deepEqual(Buffer.concat(out), content.subarray(skip), `${label} skip ${skip} chunk ${size}`);
      assert.equal(header?.size, 5000);
    }
  }
});

// ---- Saved hosts: B's one-time key over SSH ----

const children = new Set<ChildProcess>();
test.after(() => { for (const child of children) try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ } });

/** A source server: the app key logs in; each exec runs its script in /bin/sh with HOME in a temporary directory. */
async function sourceServer(appPublicKey: string) {
  const dir = mkdtempSync(join(root, 'source-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const execs: string[] = [];
  const hostKeyText = newEd25519Key('host');
  const appBlob = Buffer.from(appPublicKey.split(' ')[1], 'base64');
  const connections = new Set<{ end(): void }>();
  const server = new ssh2.Server({ hostKeys: [hostKeyText] }, (client: any) => {
    connections.add(client);
    client.on('close', () => connections.delete(client));
    client.on('error', () => {});
    client.on('authentication', (ctx: any) => {
      if (ctx.method !== 'publickey' || !ctx.key.data.equals(appBlob)) return ctx.reject(['publickey']);
      if (!ctx.signature) return ctx.accept();
      return ssh2.utils.parseKey(appPublicKey).verify(ctx.blob, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject(['publickey']);
    });
    client.on('ready', () => client.on('session', (acceptSession: () => any) => {
      acceptSession().on('exec', (accept: () => any, _reject: unknown, info: { command: string }) => {
        const stream = accept();
        const encoded = /printf %s ([A-Za-z0-9+/=]+) \| base64 -d/.exec(info.command)?.[1] ?? '';
        const script = Buffer.from(encoded, 'base64').toString('utf8');
        execs.push(script);
        const child = spawn('/bin/sh', ['-c', script], { detached: true, cwd: home, env: { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' } });
        children.add(child);
        child.stdout!.on('data', (chunk: Buffer) => stream.write(chunk));
        child.stderr!.on('data', (chunk: Buffer) => stream.stderr.write(chunk));
        stream.on('data', (chunk: Buffer) => child.stdin!.write(chunk));
        stream.on('end', () => child.stdin!.end());
        stream.on('error', () => {});
        child.on('close', code => {
          children.delete(child);
          try { stream.exit(code ?? 1); stream.end(); } catch { /* gone */ }
        });
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const blob = (ssh2.utils.parseKey(hostKeyText) as { getPublicSSH(): Buffer }).getPublicSSH();
  return {
    home, execs, blob, target: { host: '127.0.0.1', port, user: 'root' } as SshTarget,
    authorized: join(home, '.ssh', 'authorized_keys'),
    close() {
      for (const connection of connections) connection.end();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

/** A host B answering each request with the next of `answers` (by path), recording what it got. */
function fakeB(answers: { status: number; body: unknown }[]) {
  const sent: { method: string; path: string; body?: unknown; timeout: number }[] = [];
  const host: MigrationHost = {
    name: '目标',
    request: path => async call => {
      sent.push({ method: call.method, path, ...(call.body !== undefined && { body: JSON.parse(call.body) }), timeout: call.timeout });
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected ${call.method} ${path}`);
      return { status: answer.status, body: JSON.stringify(answer.body) };
    },
    download: async () => { throw new Error('unexpected download'); },
    signIn: async () => ({ ok: true }),
  };
  return { host, sent };
}

/** B's one-time public key line for job `job` (a real ed25519 key). */
function migrationKey(job: string, hostName = 'gpu-01') {
  const parsed = ssh2.utils.parseKey(newEd25519Key('x')) as { getPublicSSH(): Buffer };
  return `ssh-ed25519 ${parsed.getPublicSSH().toString('base64')} pf-migx:${job}:${hostName}`;
}

async function sshSetup() {
  const userData = mkdtempSync(join(root, 'userdata-'));
  const store = new SshStore(userData);
  const key = await store.appKey();
  const server = await sourceServer(key.publicKey);
  await store.saveTarget(SOURCE, server.target);
  await store.rememberHost(server.target, server.blob);
  return { store, server };
}

function migrationsWith(b: MigrationHost, store: SshStore) {
  return new Migrations({
    host: hostId => hostId === B ? b : undefined, hasLocal: false,
    hostName: hostId => hostId === SOURCE ? '旧机器' : undefined,
    ssh: async () => store, login: { readyTimeout: 5000, keepaliveInterval: 0 },
  });
}

test('connectSaved: B makes the job, the app key appends B\'s one-time key on the source, B logs in with it', async () => {
  const { store, server } = await sshSetup();
  try {
    const publicKey = migrationKey(id);
    const b = fakeB([
      { status: 200, body: { job: { id, status: 'login', publicKey, oneLiner: 'x' } } },
      { status: 200, body: { job: { id, status: 'ready', sameMachine: false } } },
    ]);
    const result = await migrationsWith(b.host, store).connectSaved(shown, { target: B, source: SOURCE, workspace: '/workspace/demo' });
    assert.deepEqual(result, { ok: true, job: { id, status: 'ready', sameMachine: false } });
    const knownHost = `[127.0.0.1]:${server.target.port} ssh-ed25519 ${server.blob.toString('base64')}`;
    assert.deepEqual(b.sent, [
      { method: 'POST', path: '/api/migrations', timeout: 30_000, body: {
        workspace: '/workspace/demo', source: { kind: 'ssh', host: '127.0.0.1', port: server.target.port, user: 'root', label: '旧机器', knownHost },
      } },
      { method: 'POST', path: `/api/migrations/${id}/login`, timeout: 60_000, body: { method: 'installed', confirmHostKey: true } },
    ]);
    const lines = readFileSync(server.authorized, 'utf8').split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^restrict,expiry-time="\d{12}" ssh-ed25519 [A-Za-z0-9+/]+=* pf-migx:0123456789abcdef:gpu-01$/);
    assert.equal(lines[0].slice(lines[0].indexOf('ssh-ed25519')), publicKey);
    assert.equal(statSync(dirname(server.authorized)).mode & 0o777, 0o700);
    assert.equal(statSync(server.authorized).mode & 0o777, 0o600);
    // The expiry is about 24 hours on, in the source's local time.
    const stamp = /expiry-time="(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)"/.exec(lines[0])!.slice(1).map(Number);
    const expiry = new Date(stamp[0], stamp[1] - 1, stamp[2], stamp[3], stamp[4]).getTime();
    assert.ok(Math.abs(expiry - (Date.now() + 24 * 3600_000)) < 5 * 60_000);

    // removeKey drops only this job's line; the file keeps its inode and mode.
    const other = `restrict,expiry-time="209901010000" ${migrationKey('f'.repeat(16))}`;
    writeFileSync(server.authorized, `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwn keep-me\n${lines[0]}\n${other}\n`);
    const inode = statSync(server.authorized).ino;
    const migrations = migrationsWith(b.host, store);
    assert.deepEqual(await migrations.removeKey(shown, { source: SOURCE, jobId: id }), { ok: true });
    assert.equal(readFileSync(server.authorized, 'utf8'), `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwn keep-me\n${other}\n`);
    assert.equal(statSync(server.authorized).ino, inode);
    assert.equal(statSync(server.authorized).mode & 0o777, 0o600);
    await assert.rejects(migrations.removeKey(hidden, { source: SOURCE, jobId: id }), { message: REFUSED });
    await assert.rejects(migrations.removeKey(shown, { source: SOURCE, jobId: 'pf-migx' }), { message: REFUSED });
    await assert.rejects(migrations.removeKey(shown, { source: SOURCE, jobId: `${id}\nrm -rf /` }), { message: REFUSED });
  } finally { await server.close(); }
});

test('connectSaved refuses another page and reports each step\'s failure, with the job once B has made it', async () => {
  const { store, server } = await sshSetup();
  try {
    const input = { target: B, source: SOURCE, workspace: 'demo' };
    const created = (publicKey = migrationKey(id)) => ({ status: 200, body: { job: { id, status: 'login', publicKey } } });
    const none = fakeB([]);
    await assert.rejects(migrationsWith(none.host, store).connectSaved(hidden, input), { message: REFUSED });
    await assert.rejects(migrationsWith(none.host, store).connectSaved(shown, { ...input, workspace: '' }), { message: REFUSED });
    // A host without a saved SSH target (added by address only).
    const noTarget = await migrationsWith(none.host, store).connectSaved(shown, { ...input, source: 'r-00000000000000ee' });
    assert.equal(!noTarget.ok && noTarget.code, 'no-ssh-target');
    assert.equal(none.sent.length, 0);
    // B refuses the job: its answer, no job id, nothing ran on the source.
    const busy = { error: '已有传输在跑。', ok: false, code: 'busy' };
    const refused = fakeB([{ status: 409, body: busy }]);
    assert.deepEqual(await migrationsWith(refused.host, store).connectSaved(shown, input), { ok: false, code: 'host-error', status: 409, body: busy });
    // B's key names another job: refused before anything runs on the source.
    const mismatched = fakeB([created(migrationKey('f'.repeat(16)))]);
    const wrongKey = await migrationsWith(mismatched.host, store).connectSaved(shown, input);
    assert.equal(!wrongKey.ok && wrongKey.code, 'host-error');
    assert.equal(!wrongKey.ok && wrongKey.jobId, id);
    const injected = fakeB([created(`${migrationKey(id)}\nssh-ed25519 AAAA evil`)]);
    assert.equal((await migrationsWith(injected.host, store).connectSaved(shown, input) as { code: string }).code, 'host-error');
    assert.equal(server.execs.length, 0);
    // The source cannot take it (~/.ssh is a file): the script's failure, with the job.
    mkdirSync(server.home, { recursive: true });
    writeFileSync(join(server.home, '.ssh'), 'not a directory');
    const failing = fakeB([created()]);
    const failed = await migrationsWith(failing.host, store).connectSaved(shown, input);
    assert.equal(!failed.ok && failed.code, 'ssh-failed');
    assert.equal(!failed.ok && failed.jobId, id);
    assert.equal(!failed.ok && failed.message, WORKSTATION_COPY.ssh.fail['remote-failed']);
    rmSync(join(server.home, '.ssh'));
    // B's login with the key fails: its answer, with the job.
    const denied = { error: '那台机器拒绝了临时钥匙。', ok: false, code: 'auth-failed' };
    const loginFails = fakeB([created(), { status: 401, body: denied }]);
    assert.deepEqual(await migrationsWith(loginFails.host, store).connectSaved(shown, input),
      { ok: false, code: 'host-error', status: 401, body: denied, jobId: id });
    // The source presents another host key than the one remembered.
    await store.rememberHost(server.target, (ssh2.utils.parseKey(newEd25519Key('other')) as { getPublicSSH(): Buffer }).getPublicSSH());
    const changed = await migrationsWith(fakeB([created()]).host, store).connectSaved(shown, input);
    assert.equal(!changed.ok && changed.code, 'ssh-host-changed');
    assert.equal(!changed.ok && changed.jobId, id);
  } finally { await server.close(); }
});

// ---- The kit ----

test('saveKit: B\'s kit checked against X-Kit-SHA256 and saved where the user chooses; a lost login is signed in once', async () => {
  const kit = randomBytes(300_000);
  const headers = { 'x-kit-sha256': sha(kit), 'content-disposition': 'attachment; filename="export-v02-kit.tar.gz"' };
  const dir = mkdtempSync(join(root, 'kit-'));
  type Answer = { status: number; body: Buffer; headers: Record<string, string> };
  const setup = (answers: Answer[], save: string | undefined) => {
    const downloads: [string, number][] = [];
    const saves: string[] = [];
    let signIns = 0;
    const host: MigrationHost = {
      name: '目标', request: () => { throw new Error('no request'); },
      download: async (path, maxBody) => { downloads.push([path, maxBody]); return answers.shift()!; },
      signIn: async () => { signIns += 1; return { ok: true }; },
    };
    const migrations = new Migrations({ host: hostId => hostId === B ? host : undefined, hasLocal: false, save: async name => { saves.push(name); return save; } });
    return { migrations, downloads, saves, get signIns() { return signIns; } };
  };
  const file = join(dir, 'kit.tar.gz');
  const ok = setup([{ status: 200, body: kit, headers }], file);
  assert.deepEqual(await ok.migrations.saveKit(shown, B), { ok: true, file, sha256: sha(kit) });
  assert.deepEqual(readFileSync(file), kit);
  assert.deepEqual(ok.downloads, [['/api/migrations/kit', KIT_LIMIT]]);
  assert.deepEqual(ok.saves, ['export-v02-kit.tar.gz']);
  await assert.rejects(ok.migrations.saveKit(hidden, B), { message: REFUSED });

  const corrupt = setup([{ status: 200, body: kit, headers: { ...headers, 'x-kit-sha256': 'e'.repeat(64) } }], join(dir, 'never'));
  assert.deepEqual(await corrupt.migrations.saveKit(shown, B), { ok: false, code: 'kit-corrupt' });
  assert.deepEqual(corrupt.saves, []);
  const cancelled = setup([{ status: 200, body: kit, headers }], undefined);
  assert.deepEqual(await cancelled.migrations.saveKit(shown, B), { ok: false, code: 'cancelled' });
  assert.equal(existsSync(join(dir, 'never')), false);
  const missing = { error: '这台主机没有导出工具。', ok: false, code: 'kit-missing' };
  const absent = setup([{ status: 404, body: Buffer.from(JSON.stringify(missing)), headers: {} }], file);
  assert.deepEqual(await absent.migrations.saveKit(shown, B), { ok: false, code: 'host-error', status: 404, body: missing });
  const lost = Buffer.from(JSON.stringify({ error: '主机登录已失效，请重新登录。', accepted: false }));
  const relogin = setup([{ status: 401, body: lost, headers: {} }, { status: 200, body: kit, headers }], join(dir, 'again.tar.gz'));
  assert.equal((await relogin.migrations.saveKit(shown, B)).ok, true);
  assert.equal(relogin.signIns, 1);
  assert.deepEqual(await relogin.migrations.saveKit(shown, 'r-0000000000000009'), { ok: false, code: 'not-found', message: WORKSTATION_COPY.fail.notFound });
});

// ---- The channels ----

test('every channel is registered and refuses a sender that is no host page, or any while quitting', async () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  let quitting = false;
  const reg = {
    ipc: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { handlers.set(channel, handler); } },
    app: { on: () => {}, getPath: () => root },
    ready: Promise.resolve(),
    quitting: () => quitting,
    sender: (event: unknown) => (event as { from?: { id: string; shown: boolean } }).from,
    net: { request: () => { throw new Error('no network'); } },
    partition: () => ({}),
    remote: () => undefined,
    readKey: async () => 'k',
    signInRemote: async () => ({ ok: true }),
    userData: root, home: root,
    dialog: { showSaveDialog: async () => ({ canceled: true, filePath: '' }) },
    window: () => undefined,
  } as unknown as MigrationRegistration;
  registerMigration(reg);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(CLIENT_MIGRATION).sort());
  const relay = handlers.get(CLIENT_MIGRATION.relay)!;
  await assert.rejects(relay({}, B, { method: 'GET', path: '/api/migrations' }), { message: REFUSED });
  assert.deepEqual(await relay({ from: hidden }, B, { method: 'GET', path: '/api/migrations' }),
    { ok: false, code: 'not-found', message: WORKSTATION_COPY.fail.notFound });
  await assert.rejects(relay({ from: hidden }, B, { method: 'POST', path: '/api/migrations', body: {} }), { message: REFUSED });
  // A Mac app without its own host: no local engines, no pump.
  assert.deepEqual(await handlers.get(CLIENT_MIGRATION.localEngines)!({ from: hidden }), { ok: false, code: 'no-local-host' });
  await assert.rejects(handlers.get(CLIENT_MIGRATION.pumpLocal)!({ from: hidden }, { jobId: id }), { message: REFUSED });
  quitting = true;
  await assert.rejects(relay({ from: shown }, B, { method: 'GET', path: '/api/migrations' }), { message: REFUSED });
});

test('a saved host\'s certificate failure on the relay is worded by the app\'s tlsMessage for its address', async () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>();
  const asked: [string, string][] = [];
  const saved = '无法验证 办公室 的 HTTPS 证书：点顶栏主机菜单「办公室」一行的「管理…」，在「网络」点「重新取回证书」。';
  const reg = {
    ipc: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => { handlers.set(channel, handler); } },
    app: { on: () => {}, getPath: () => root },
    ready: Promise.resolve(),
    quitting: () => false,
    sender: (event: unknown) => (event as { from?: { id: string; shown: boolean } }).from,
    net: { request: () => { throw new Error('net::ERR_CERT_AUTHORITY_INVALID'); } },
    partition: () => ({}),
    remote: (host: string) => host === B ? { name: '办公室', origin: 'https://office.test' } : undefined,
    readKey: async () => 'k',
    signInRemote: async () => ({ ok: true }),
    tlsMessage: async (origin: string, name: string) => { asked.push([origin, name]); return saved; },
    userData: root, home: root,
    dialog: { showSaveDialog: async () => ({ canceled: true, filePath: '' }) },
    window: () => undefined,
  } as unknown as MigrationRegistration;
  registerMigration(reg);
  assert.deepEqual(await handlers.get(CLIENT_MIGRATION.relay)!({ from: hidden }, B, { method: 'GET', path: '/api/migrations' }),
    { ok: false, code: 'tls', message: saved });
  assert.deepEqual(asked, [['https://office.test', '办公室']]);
});

// ---- The local pump, against a stand-in Docker CLI ----

const fakeDocker = String.raw`#!/usr/bin/env node
// Stand-in Docker CLI. $FAKE/<engine>/ is an engine (the socket's base name, or the --context name): 'up' makes it
// answer, ps.jsonl is its docker ps, c/<container>/root/ a container's files, c/<container>/stopped a stopped one.
// $FAKE/drop: the next tail stops after that many bytes and fails; $FAKE/slow: tail and cp send 64 KiB per 20 ms.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const FAKE = process.env.FAKE;
let args = process.argv.slice(2);
let engine;
if (args[0] === '-H') { engine = path.basename(args[1].replace(/^unix:\/\//, ''), '.sock'); args = args.slice(2); }
else if (args[0] === '--context') { engine = args[1]; args = args.slice(2); }
fs.appendFileSync(path.join(FAKE, 'calls.log'), JSON.stringify([engine, ...args]) + '\n');
const dir = path.join(FAKE, engine);
const box = c => path.join(dir, 'c', c);
const [command, ...rest] = args;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function send(file, start, end) {
  const slow = fs.existsSync(path.join(FAKE, 'slow'));
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(65536);
  for (let at = start; at < end;) {
    const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - at), at);
    if (!n) break;
    if (!process.stdout.write(buffer.subarray(0, n))) await new Promise(resolve => process.stdout.once('drain', resolve));
    at += n;
    if (slow) await sleep(20);
  }
}
async function main() {
  if (command === 'version') { if (!fs.existsSync(path.join(dir, 'up'))) process.exit(1); console.log('27.3.1'); return; }
  if (command === 'ps') { process.stdout.write(fs.readFileSync(path.join(dir, 'ps.jsonl'), 'utf8')); return; }
  if (command === 'inspect') {
    const [, format, c] = rest;
    if (!fs.existsSync(box(c))) { console.error('Error: No such object: ' + c); process.exit(1); }
    console.log(format === '{{.Id}}' ? c : String(!fs.existsSync(path.join(box(c), 'stopped'))));
    return;
  }
  if (command === 'exec') {
    // exec [-i] [--user U] <container> <argv…>
    let at = 0;
    while (rest[at] === '-i' || rest[at] === '--user') at += rest[at] === '--user' ? 2 : 1;
    const c = rest[at];
    const argv = rest.slice(at + 1);
    if (!fs.existsSync(box(c)) || fs.existsSync(path.join(box(c), 'stopped'))) { console.error('container not running'); process.exit(1); }
    const fsRoot = path.join(box(c), 'root');
    const mapped = argv.map(arg => arg.startsWith('/') ? fsRoot + arg : arg);
    if (argv[0] === 'tail') {
      const file = mapped.at(-1);
      const size = fs.statSync(file).size;
      const start = Number(argv[2].slice(1)) - 1;
      const dropFile = path.join(FAKE, 'drop');
      if (fs.existsSync(dropFile)) {
        const bytes = Number(fs.readFileSync(dropFile, 'utf8'));
        fs.rmSync(dropFile);
        await send(file, start, Math.min(size, start + bytes));
        // Fails once its bytes are out (process.exit would drop what the pipe has not taken yet).
        process.exitCode = 1;
        return;
      }
      await send(file, start, size);
      return;
    }
    const capture = argv[0] === 'sh';
    const result = spawnSync(mapped[0], mapped.slice(1), { stdio: ['inherit', capture ? 'pipe' : 'inherit', 'inherit'],
      env: { ...process.env, HOME: path.join(fsRoot, 'root') } });
    if (capture) process.stdout.write(result.stdout.toString().split(fsRoot).join(''));
    process.exit(result.status ?? 1);
  }
  if (command === 'cp') {
    const [from] = rest;
    const at = from.indexOf(':');
    const c = from.slice(0, at);
    const file = path.join(box(c), 'root') + from.slice(at + 1);
    if (!fs.existsSync(file)) { console.error('Error: Could not find the file'); process.exit(1); }
    const size = fs.statSync(file).size;
    const header = Buffer.alloc(512);
    header.write(path.basename(file), 0);
    header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116);
    header.write(size.toString(8).padStart(11, '0') + '\0', 124);
    header.write((1764800000).toString(8).padStart(11, '0') + '\0', 136);
    header.write('0', 156); header.write('ustar\0' + '00', 257); header.fill(' ', 148, 156);
    let sum = 0; for (const byte of header) sum += byte;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    process.stdout.write(header);
    await send(file, 0, size);
    process.stdout.write(Buffer.alloc((512 - (size % 512)) % 512 + 1024));
    return;
  }
  console.error('fake docker: unsupported ' + args.join(' '));
  process.exit(2);
}
main();
`;

type FakeJob = { id: string; status: string; source: Record<string, unknown>; package: { name: string; size: number; sha256: string }; partPath: string };

/** A stand-in Docker (two engines and Kiri) and a stand-in host B whose job offsets are the part file's size. */
function pumpWorld(options: { running?: () => boolean } = {}) {
  const fake = mkdtempSync(join(root, 'fake-'));
  const docker = join(fake, 'docker');
  writeFileSync(docker, fakeDocker, { mode: 0o755 });
  const sock = join(fake, 'sock');
  mkdirSync(sock);
  const sockets = {
    'docker-desktop': join(sock, 'desktop.sock'), docker: join(sock, 'var.sock'),
    orbstack: join(sock, 'orb.sock'), colima: join(sock, 'colima.sock'),
  };
  const engine = (name: string, up = true) => {
    mkdirSync(join(fake, name, 'c'), { recursive: true });
    if (up) writeFileSync(join(fake, name, 'up'), '');
  };
  const container = (engineName: string, cid: string, files: Record<string, Buffer> = {}) => {
    for (const [path, bytes] of Object.entries(files)) {
      mkdirSync(dirname(join(fake, engineName, 'c', cid, 'root', path)), { recursive: true });
      writeFileSync(join(fake, engineName, 'c', cid, 'root', path), bytes);
    }
    mkdirSync(join(fake, engineName, 'c', cid, 'root'), { recursive: true });
  };
  const kiriRoot = join(fake, 'kiri', 'c', 'kiri-host', 'root');
  mkdirSync(join(kiriRoot, 'workspace', 'demo', 'v02-import'), { recursive: true });
  const jobs = new Map<string, FakeJob>();
  const told: string[] = [];
  const part = (job: FakeJob) => join(kiriRoot, job.partPath);
  const received = (job: FakeJob) => existsSync(part(job)) ? statSync(part(job)).size : 0;
  const view = (job: FakeJob) => ({ ...job, progress: { received: received(job), size: job.package.size } });
  const answer = (status: number, body: unknown): MigrationRelayResult => ({ ok: true, status, body });
  let local: LocalMigration;
  const pumpJobs: PumpJobs = {
    async get(jobId) {
      const job = jobs.get(jobId);
      return job ? answer(200, { job: view(job) }) : answer(404, { error: 'x', ok: false, code: 'not-found' });
    },
    async list() { return answer(200, { jobs: [...jobs.values()].map(view) }); },
    async pumped(jobId, size) {
      told.push(`pumped ${jobId} ${size}`);
      const job = jobs.get(jobId)!;
      if (received(job) !== size) return answer(409, { error: 'x', ok: false, code: 'incomplete' });
      job.status = 'verifying';
      return answer(200, { job: view(job) });
    },
    async cancel(jobId) {
      told.push(`cancel ${jobId}${local.pumping(jobId) ? ' while pumping' : ''}`);
      const job = jobs.get(jobId)!;
      job.status = 'canceled';
      rmSync(part(job), { force: true });
      return answer(200, { job: view(job) });
    },
  };
  const deps: LocalMigrationDeps = {
    docker, env: { PATH: process.env.PATH, FAKE: fake }, sockets, kiri: ['--context', 'kiri'], kiriSocket: join(sock, 'kiri.sock'),
    kiriContainer: 'kiri-host', jobs: pumpJobs, localRunning: options.running ?? (() => true), delays: [20], home: join(fake, 'mac-home'),
  };
  local = new LocalMigration(deps);
  const calls = () => existsSync(join(fake, 'calls.log'))
    ? readFileSync(join(fake, 'calls.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]) : [];
  const addJob = (jobId: string, source: Record<string, unknown>, pkg: Buffer, status = 'waiting-pump') => {
    const job: FakeJob = {
      id: jobId, status, source: { kind: 'mac-local', label: 'x', ...source },
      package: { name: 'pf-v02-export-1.tar.gz', size: pkg.length, sha256: sha(pkg) }, partPath: `/workspace/demo/v02-import/.part-${jobId}`,
    };
    jobs.set(jobId, job);
    return job;
  };
  return { fake, sock, sockets, engine, container, kiriRoot, jobs, told, part, local, calls, addJob, deps };
}

const CID = '1'.repeat(64);
const PKG_PATH = '/workspace/proj/pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz';

test('the pump moves the rest from B\'s offset into the part file, then tells B; a drop goes on from the new offset', async () => {
  const world = pumpWorld();
  world.engine('desktop');
  const pkg = makePackage(700_000);
  world.container('desktop', CID, { [PKG_PATH]: pkg });
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  const job = world.addJob(id, { container: CID, path: PKG_PATH }, pkg);
  // B already holds the first 1000 bytes.
  writeFileSync(world.part(job), pkg.subarray(0, 1000));
  // The first stream drops after 300 000 bytes.
  writeFileSync(join(world.fake, 'drop'), '300000');
  assert.deepEqual(await world.local.pump({ jobId: id, engine: 'docker-desktop', container: CID, path: PKG_PATH }), { ok: true });
  assert.equal(world.local.pumping(id), true);
  // A second call attaches to it.
  assert.deepEqual(await world.local.pump({ jobId: id, engine: 'docker-desktop', container: CID, path: PKG_PATH }), { ok: true });
  await world.local.idle(id);
  assert.deepEqual(readFileSync(world.part(job)), pkg);
  assert.deepEqual(world.told, [`pumped ${id} ${pkg.length}`]);
  const tails = world.calls().filter(call => call[1] === 'exec' && call[3] === 'tail');
  assert.deepEqual(tails.map(call => [call[0], call[5]]), [['desktop', '+1001'], ['desktop', '+301001']]);
  const writes = world.calls().filter(call => call[0] === 'kiri');
  // As the host user, root (dev.31: kiri/start.mjs runs the local host as 0:0; the part's directory is root's 0700).
  assert.deepEqual(writes[0], ['kiri', 'exec', '-i', '--user', '0:0', 'kiri-host', 'sh', '-c', 'cat >> "$1"', '_', job.partPath]);
  assert.equal(world.local.pumping(id), false);
});

test('a stopped container is read through docker cp, past the bytes B has; this Mac\'s files from the offset', async () => {
  const world = pumpWorld();
  world.engine('orb');
  writeFileSync(join(world.sock, 'orb.sock'), '');
  const pkg = makePackage(400_000);
  world.container('orb', CID, { [PKG_PATH]: pkg });
  writeFileSync(join(world.fake, 'orb', 'c', CID, 'stopped'), '');
  const job = world.addJob(id, { container: CID, path: PKG_PATH }, pkg, 'transferring');
  writeFileSync(world.part(job), pkg.subarray(0, 5000));
  assert.deepEqual(await world.local.pump({ jobId: id, engine: 'orbstack', container: CID, path: PKG_PATH }), { ok: true });
  await world.local.idle(id);
  assert.deepEqual(readFileSync(world.part(job)), pkg);
  assert.ok(world.calls().some(call => call[0] === 'orb' && call[1] === 'cp' && call[2] === `${CID}:${PKG_PATH}`));
  assert.ok(!world.calls().some(call => call[1] === 'exec' && call[3] === 'tail'));

  const other = 'fedcba9876543210';
  const file = join(world.fake, 'mac', 'pf-v02-export-mac.tar.gz');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, pkg);
  const macJob = world.addJob(other, { path: file }, pkg);
  writeFileSync(world.part(macJob), pkg.subarray(0, 123_457));
  await assert.rejects(world.local.pump({ jobId: other, engine: 'mac', container: CID, path: file }), { message: REFUSED });
  assert.deepEqual(await world.local.pump({ jobId: other, engine: 'mac', path: file }), { ok: true });
  await world.local.idle(other);
  assert.deepEqual(readFileSync(world.part(macJob)), pkg);
  assert.deepEqual(world.told, [`pumped ${id} ${pkg.length}`, `pumped ${other} ${pkg.length}`]);
});

test('cancelLocal stops the stream before B cancels: nothing is written after B has removed the part file', async () => {
  const world = pumpWorld();
  world.engine('desktop');
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  const pkg = randomBytes(8 * 1024 * 1024);
  world.container('desktop', CID, { [PKG_PATH]: pkg });
  writeFileSync(join(world.fake, 'slow'), '');
  const job = world.addJob(id, { container: CID, path: PKG_PATH }, pkg);
  await world.local.pump({ jobId: id, engine: 'docker-desktop', container: CID, path: PKG_PATH });
  for (let tries = 0; !(existsSync(world.part(job)) && statSync(world.part(job)).size > 0); tries++) {
    assert.ok(tries < 500, 'the pump wrote nothing');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const migrations = new Migrations({ host: () => undefined, hasLocal: true });
  migrations.local = world.local;
  await assert.rejects(migrations.cancelLocal(hidden, id), { message: REFUSED });
  const canceled = await migrations.cancelLocal(shown, id);
  assert.equal(canceled.ok && canceled.status, 200);
  assert.equal(world.local.pumping(id), false);
  assert.deepEqual(world.told, [`cancel ${id}`]);
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(existsSync(world.part(job)), false);
});

test('pumpLocal checks the page\'s source against B\'s job; the app resumes unfinished jobs on the engine that has the container', async () => {
  const world = pumpWorld();
  world.engine('desktop');
  world.engine('orb');
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  writeFileSync(join(world.sock, 'orb.sock'), '');
  const pkg = makePackage(200_000);
  world.container('orb', CID, { [PKG_PATH]: pkg });
  const job = world.addJob(id, { container: CID, path: PKG_PATH }, pkg);
  const other = '2'.repeat(64);
  const state = async (input: object) => {
    const result = await world.local.pump(input);
    return !result.ok && result.code;
  };
  assert.equal(await state({ jobId: id, engine: 'orbstack', container: other, path: PKG_PATH }), 'state');
  assert.equal(await state({ jobId: id, engine: 'orbstack', container: CID, path: '/workspace/other.tar.gz' }), 'state');
  assert.equal(await state({ jobId: 'aaaaaaaaaaaaaaaa', engine: 'orbstack', container: CID, path: PKG_PATH }), 'state');
  job.status = 'importable';
  assert.equal(await state({ jobId: id, engine: 'orbstack', container: CID, path: PKG_PATH }), 'state');
  for (const bad of [
    { jobId: 'x', engine: 'orbstack', container: CID, path: PKG_PATH }, { jobId: id, engine: 'podman', container: CID, path: PKG_PATH },
    { jobId: id, engine: 'orbstack', container: 'abc', path: PKG_PATH }, { jobId: id, engine: 'orbstack', container: CID, path: 'relative.tar.gz' },
    { jobId: id, engine: 'orbstack', container: CID, path: '/a/../b.tar.gz' }, { jobId: id, engine: 'orbstack', container: CID },
    { jobId: id, engine: 'mac', path: '/etc/passwd' }, null,
  ]) await assert.rejects(world.local.pump(bad), { message: REFUSED }, JSON.stringify(bad));
  assert.equal(world.local.pumping(id), false);

  // The app starts again: the job waits for this Mac; its container is on OrbStack, not Docker Desktop.
  job.status = 'waiting-pump';
  writeFileSync(world.part(job), pkg.subarray(0, 77));
  assert.equal(await world.local.resumeAll(), true);
  assert.equal(world.local.pumping(id), true);
  await world.local.idle(id);
  assert.deepEqual(readFileSync(world.part(job)), pkg);
  assert.ok(world.calls().some(call => call[0] === 'desktop' && call[1] === 'inspect'));
  assert.ok(world.calls().some(call => call[0] === 'orb' && call[1] === 'exec' && call[5] === '+78'));
  // Nothing left to resume; a list B cannot answer is tried again later.
  assert.equal(await world.local.resumeAll(), true);
  assert.equal(world.local.pumping(id), false);
  const unread = new LocalMigration({ ...world.deps, jobs: { ...world.deps.jobs, list: async () => ({ ok: false, code: 'unreachable' }) } });
  assert.equal(await unread.resumeAll(), false);
});

test('the pump stops without telling B when the source changed size or this Mac\'s host is not running', async () => {
  const world = pumpWorld();
  world.engine('desktop');
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  const pkg = makePackage(100_000);
  world.container('desktop', CID, { [PKG_PATH]: Buffer.concat([pkg, Buffer.from('grown')]) });
  const job = world.addJob(id, { container: CID, path: PKG_PATH }, pkg);
  await world.local.pump({ jobId: id, engine: 'docker-desktop', container: CID, path: PKG_PATH });
  await world.local.idle(id);
  assert.equal(existsSync(world.part(job)), false);
  assert.deepEqual(world.told, []);
  const stopped = pumpWorld({ running: () => false });
  stopped.engine('desktop');
  writeFileSync(join(stopped.sock, 'desktop.sock'), '');
  stopped.container('desktop', CID, { [PKG_PATH]: pkg });
  const idle = stopped.addJob(id, { container: CID, path: PKG_PATH }, pkg);
  await stopped.local.pump({ jobId: id, engine: 'docker-desktop', container: CID, path: PKG_PATH });
  await stopped.local.idle(id);
  assert.equal(existsSync(stopped.part(idle)), false);
});

test('engines: each socket that answers once, never Kiri\'s own; containers and packages of an engine', async () => {
  const world = pumpWorld();
  world.engine('desktop');
  world.engine('orb', false);
  world.engine('kiri');
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  // /var/run/docker.sock → Docker Desktop's socket: listed once.
  symlinkSync(join(world.sock, 'desktop.sock'), join(world.sock, 'var.sock'));
  world.engine('var');
  writeFileSync(join(world.sock, 'orb.sock'), '');
  writeFileSync(join(world.sock, 'kiri.sock'), '');
  // Colima's socket is Kiri's: no source.
  symlinkSync(join(world.sock, 'kiri.sock'), join(world.sock, 'colima.sock'));
  assert.deepEqual(await world.local.engines(), { ok: true, engines: [{ id: 'docker-desktop', socket: join(world.sock, 'desktop.sock'), version: '27.3.1' }] });

  const pkg = makePackage(50_000);
  const digest = sha(pkg);
  world.container('desktop', CID, {
    [PKG_PATH]: pkg, [`${PKG_PATH}.sha256`]: Buffer.from(`${digest}  pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz\n`),
    '/root/pf-v02-export-2.tar.gz': Buffer.from('not a package'),
    '/workspace/notes.txt': Buffer.from('x'),
  });
  writeFileSync(join(world.fake, 'desktop', 'ps.jsonl'), `${JSON.stringify({ ID: CID, Names: 'ws', Image: 'polyforge-workstation:v0.2.4', State: 'running', Labels: '' })}\n`);
  assert.deepEqual(await world.local.containers('docker-desktop'), {
    ok: true, containers: [{ id: CID, name: 'ws', image: 'polyforge-workstation:v0.2.4', state: 'running', candidate: true }],
  });
  // Only the fields read: '{{json .}}' would make the engine measure every container's size.
  assert.deepEqual(world.calls().find(call => call[1] === 'ps'), ['desktop', 'ps', '-a', '--no-trunc', '--format', PS_FORMAT]);
  assert.equal((await world.local.containers('orbstack') as { code: string }).code, 'docker-failed');
  assert.deepEqual(await world.local.containers('colima'), { ok: false, code: 'engine-missing' });
  await assert.rejects(world.local.containers('kiri'), { message: REFUSED });

  const listed = await world.local.packages({ engine: 'docker-desktop', container: CID });
  assert.equal(listed.ok, true);
  const found = listed.ok ? listed.packages.sort((a, b) => a.path.localeCompare(b.path)) : [];
  // A file of the package's name that holds no manifest is no package: not listed (the host's own search drops it too).
  assert.deepEqual(found.map(({ path, size, sha256 }) => ({ path, size, sha256 })), [
    { path: PKG_PATH, size: pkg.length, sha256: digest },
  ]);
  const one = await world.local.packages({ engine: 'docker-desktop', container: CID, path: PKG_PATH });
  assert.deepEqual(one.ok && one.packages.map(({ path, size, sha256 }) => ({ path, size, sha256 })), [{ path: PKG_PATH, size: pkg.length, sha256: digest }]);
  assert.deepEqual(await world.local.packages({ engine: 'docker-desktop', container: CID, path: '/root/pf-v02-export-2.tar.gz' }), { ok: false, code: 'not-package' });
  assert.deepEqual(await world.local.packages({ engine: 'docker-desktop', container: CID, path: '/root/none.tar.gz' }), { ok: true, packages: [] });
  assert.deepEqual(await world.local.packages({ engine: 'docker-desktop', container: '9'.repeat(64) }), { ok: false, code: 'container-missing' });
  // A stopped container lists nothing, but a typed path is read through docker cp.
  writeFileSync(join(world.fake, 'desktop', 'c', CID, 'stopped'), '');
  assert.deepEqual(await world.local.packages({ engine: 'docker-desktop', container: CID }), { ok: false, code: 'container-stopped' });
  const copied = await world.local.packages({ engine: 'docker-desktop', container: CID, path: PKG_PATH });
  assert.deepEqual(copied.ok && copied.packages.map(({ manifest: _, ...rest }) => rest), [{ path: PKG_PATH, size: pkg.length, mtime: 1_764_800_000_000, sha256: digest }]);
  // This Mac's files: a typed path only.
  const file = join(world.fake, 'pf-v02-export-mac.tar.gz');
  writeFileSync(file, pkg);
  const mac = await world.local.packages({ engine: 'mac', path: file });
  assert.deepEqual(mac.ok && mac.packages.map(({ path, size }) => ({ path, size })), [{ path: file, size: pkg.length }]);
  await assert.rejects(world.local.packages({ engine: 'mac' }), { message: REFUSED });
});

/** A package whose manifest says where and when it was exported; `filler` incompressible characters push its end out. */
function exportPackage(fields: Record<string, unknown>, filler = 0) {
  const doc = { format: 'pf-v02-export/2', exportId: 'e-mac', createdAt: '2026-12-04T01:02:03Z', source: { environment: 'docker', workspace: '/workspace/demo-ws' },
    totals: { entries: 1, bytes: 10 }, ...fields, entries: [{ path: 'files/a', size: 10, pad: randomBytes(filler / 2).toString('hex') }] };
  const manifest = Buffer.from(`${JSON.stringify(doc)}\n`);
  const body = randomBytes(10);
  return gzipSync(Buffer.concat([ustar('manifest.json', manifest.length), manifest, pad(manifest.length),
    ustar('files/a', body.length), body, pad(body.length), Buffer.alloc(1024)]), { level: 1 });
}

test('packages carry what their manifest says: a running container\'s search and a typed path, a stopped container, this Mac\'s files', { timeout: 60_000 }, async () => {
  const world = pumpWorld();
  world.engine('desktop');
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  const summary = { exportId: 'e-mac', createdAt: '2026-12-04T01:02:03Z', environment: 'docker', workspace: '/workspace/demo-ws', entries: 1, bytes: 10 };
  const plain = exportPackage({});
  const marked = exportPackage({ test: 'migx', exportId: 'e-test' });
  // A manifest past the first read (256 KiB of compressed head) is read on a longer head.
  const long = exportPackage({ exportId: 'e-long' }, 600_000);
  assert.ok(long.length > 300 * 1024, String(long.length));
  world.container('desktop', CID, {
    '/workspace/a/pf-v02-export-plain.tar.gz': plain, '/root/pf-v02-export-test.tar.gz': marked,
    '/home/u/pf-v02-export-long.tar.gz': long, '/root/pf-v02-export-junk.tar.gz': Buffer.from('not a package'),
  });
  const listed = await world.local.packages({ engine: 'docker-desktop', container: CID });
  assert.equal(listed.ok, true);
  const byPath = new Map((listed.ok ? listed.packages : []).map(row => [row.path, row.manifest]));
  assert.deepEqual([...byPath.keys()].sort(), ['/home/u/pf-v02-export-long.tar.gz', '/root/pf-v02-export-test.tar.gz', '/workspace/a/pf-v02-export-plain.tar.gz']);
  assert.deepEqual(byPath.get('/workspace/a/pf-v02-export-plain.tar.gz'), summary);
  assert.deepEqual(byPath.get('/root/pf-v02-export-test.tar.gz'), { ...summary, exportId: 'e-test', test: 'migx' });
  assert.deepEqual(byPath.get('/home/u/pf-v02-export-long.tar.gz'), { ...summary, exportId: 'e-long' });
  const typed = await world.local.packages({ engine: 'docker-desktop', container: CID, path: '/workspace/a/pf-v02-export-plain.tar.gz' });
  assert.deepEqual(typed.ok && typed.packages.map(row => row.manifest), [summary]);
  writeFileSync(join(world.fake, 'desktop', 'c', CID, 'stopped'), '');
  const stopped = await world.local.packages({ engine: 'docker-desktop', container: CID, path: '/root/pf-v02-export-test.tar.gz' });
  assert.deepEqual(stopped.ok && stopped.packages.map(row => row.manifest), [{ ...summary, exportId: 'e-test', test: 'migx' }]);
  const file = join(world.fake, 'pf-v02-export-mac.tar.gz');
  writeFileSync(file, long);
  const mac = await world.local.packages({ engine: 'mac', path: file });
  assert.deepEqual(mac.ok && mac.packages.map(row => row.manifest), [{ ...summary, exportId: 'e-long' }]);
});

test('installKit: this Mac\'s host\'s kit into a running container of this Mac\'s Docker, both skills directories; its refusals', { timeout: 60_000 }, async () => {
  const world = pumpWorld();
  world.engine('desktop');
  writeFileSync(join(world.sock, 'desktop.sock'), '');
  world.container('desktop', CID);
  const kitTar = (files: Record<string, string>) => {
    const parts: Buffer[] = [];
    for (const [name, body] of Object.entries(files)) parts.push(ustar(name, Buffer.byteLength(body)), Buffer.from(body), pad(Buffer.byteLength(body)));
    return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
  };
  const kit = kitTar({ 'export-v02/SKILL.md': '---\nname: export-v02\n---\n', 'export-v02/export-v02.mjs': 'console.log(1);\n' });
  let answers: { status: number; body: Buffer; headers: Record<string, string> }[] = [];
  const downloads: string[] = [];
  const local: MigrationHost = {
    name: '本机主机', request: () => { throw new Error('no request'); },
    download: async path => { downloads.push(path); return answers.shift()!; },
    signIn: async () => ({ ok: true }),
  };
  const migrations = new Migrations({ host: hostId => hostId === 'local' ? local : undefined, hasLocal: true });
  migrations.local = world.local;
  const input = { engine: 'docker-desktop', container: CID };
  const good = () => ({ status: 200, body: kit, headers: { 'x-kit-sha256': sha(kit) } });

  answers = [good()];
  assert.deepEqual(await migrations.installKit(shown, input),
    { ok: true, installed: ['/root/.pi/agent/skills/export-v02', '/root/.claude/skills/export-v02'] });
  const home = join(world.fake, 'desktop', 'c', CID, 'root', 'root');
  for (const dir of ['.pi/agent/skills', '.claude/skills']) {
    assert.equal(readFileSync(join(home, dir, 'export-v02', 'export-v02.mjs'), 'utf8'), 'console.log(1);\n');
  }
  assert.deepEqual(downloads, ['/api/migrations/kit']);
  // docker -H <engine> exec -i <container> sh -c <the script>, the kit unpacked to a plain tar on its stdin.
  assert.deepEqual(world.calls().find(call => call[1] === 'exec'), ['desktop', 'exec', '-i', CID, 'sh', '-c', INSTALL_KIT_SCRIPT]);

  // Refused before anything runs: another page, an engine or a container it does not take.
  await assert.rejects(migrations.installKit(hidden, input), { message: REFUSED });
  await assert.rejects(migrations.installKit(shown, { engine: 'mac', container: CID }), { message: REFUSED });
  await assert.rejects(migrations.installKit(shown, { engine: 'docker-desktop', container: 'ws' }), { message: REFUSED });
  assert.deepEqual(await new Migrations({ host: () => undefined, hasLocal: false }).installKit(shown, input), { ok: false, code: 'no-local-host' });
  // The kit does not match its X-Kit-SHA256, or the host has none.
  answers = [{ ...good(), headers: { 'x-kit-sha256': 'e'.repeat(64) } }];
  assert.deepEqual(await migrations.installKit(shown, input), { ok: false, code: 'kit-corrupt' });
  const missing = { error: '目标主机没有导出工具，请先升级它。', ok: false, code: 'kit-missing' };
  answers = [{ status: 404, body: Buffer.from(JSON.stringify(missing)), headers: {} }];
  assert.deepEqual(await migrations.installKit(shown, input), { ok: false, code: 'host-error', status: 404, body: missing });
  // A container that is gone or stopped.
  answers = [good()];
  assert.deepEqual(await migrations.installKit(shown, { ...input, container: '9'.repeat(64) }), { ok: false, code: 'container-missing' });
  writeFileSync(join(world.fake, 'desktop', 'c', CID, 'stopped'), '');
  answers = [good()];
  assert.deepEqual(await migrations.installKit(shown, input), { ok: false, code: 'container-stopped' });
  rmSync(join(world.fake, 'desktop', 'c', CID, 'stopped'));
  // The script fails (Claude Code's directory cannot be made): the last stderr line, Pi's copy as it was.
  writeFileSync(join(home, '.pi/agent/skills/export-v02/SKILL.md'), 'kept');
  rmSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude'), 'a file');
  answers = [good()];
  const failed = await migrations.installKit(shown, input);
  assert.equal(failed.ok, false);
  assert.equal(!failed.ok && failed.code, 'install-failed');
  assert.match(!failed.ok && failed.detail || '', /mkdir/);
  assert.equal(readFileSync(join(home, '.pi/agent/skills/export-v02/SKILL.md'), 'utf8'), 'kept');
});

test('installKit into this Mac itself (engine mac, no container, polyforge#319 a): its user\'s two skills directories by a local sh, no docker; a HOME it cannot write fails with the reason', { timeout: 60_000 }, async () => {
  const world = pumpWorld();
  const home = join(world.fake, 'mac-home');
  mkdirSync(home);
  const body = (name: string, text: string) => [ustar(name, Buffer.byteLength(text)), Buffer.from(text), pad(Buffer.byteLength(text))];
  const kit = gzipSync(Buffer.concat([...body('export-v02/SKILL.md', '---\nname: export-v02\n---\n'), ...body('export-v02/export-v02.mjs', 'console.log(1);\n'), Buffer.alloc(1024)]));
  const good = () => ({ status: 200, body: kit, headers: { 'x-kit-sha256': sha(kit) } });
  let answers = [good()];
  const local: MigrationHost = {
    name: '本机主机', request: () => { throw new Error('no request'); },
    download: async () => answers.shift()!, signIn: async () => ({ ok: true }),
  };
  const migrations = new Migrations({ host: hostId => hostId === 'local' ? local : undefined, hasLocal: true });
  migrations.local = world.local;
  assert.deepEqual(await migrations.installKit(shown, { engine: 'mac' }),
    { ok: true, installed: [join(home, '.pi/agent/skills/export-v02'), join(home, '.claude/skills/export-v02')] });
  for (const dir of ['.pi/agent/skills', '.claude/skills']) assert.equal(readFileSync(join(home, dir, 'export-v02', 'export-v02.mjs'), 'utf8'), 'console.log(1);\n');
  assert.equal(world.calls().length, 0, 'no docker');
  // Claude Code's directory cannot be made: the script's own reason, Pi's copy as it was.
  writeFileSync(join(home, '.pi/agent/skills/export-v02/SKILL.md'), 'kept');
  rmSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude'), 'a file');
  answers = [good()];
  const failed = await migrations.installKit(shown, { engine: 'mac' });
  assert.equal(!failed.ok && failed.code, 'install-failed');
  assert.match(!failed.ok && failed.detail || '', /mkdir/);
  assert.equal(readFileSync(join(home, '.pi/agent/skills/export-v02/SKILL.md'), 'utf8'), 'kept');
  // This Mac takes no container, a container engine takes no missing one.
  await assert.rejects(migrations.installKit(shown, { engine: 'mac', container: CID }), { message: REFUSED });
  await assert.rejects(migrations.installKit(shown, { engine: 'docker-desktop' }), { message: REFUSED });
});

// ---- Against this machine's Docker (opt in) ----

const realDocker = process.env.PF_MIGX_DOCKER_TEST === '1';
test('real Docker: list, find and pump a package from one container into another as the host user, resuming at an offset', { skip: !realDocker && 'set PF_MIGX_DOCKER_TEST=1' }, async () => {
  const suffix = randomBytes(4).toString('hex');
  const src = `pf286-d29-migx-mac-src-${suffix}`;
  const kiri = `pf286-d29-migx-mac-kiri-${suffix}`;
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
  const dir = mkdtempSync(join(root, 'real-'));
  try {
    const srcId = docker('run', '-d', '--name', src, '--label', 'com.docker.compose.service=workstation-1', 'alpine:3', 'sleep', '600');
    // Root, the host user kiri/start.mjs runs the local host as since dev.31: the part's directory is root's 0700.
    docker('run', '-d', '--name', kiri, '--user', '0:0', 'node:24.22.2-bookworm-slim', 'sleep', '600');
    const pkg = makePackage(24 * 1024 * 1024);
    const local = join(dir, 'pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz');
    writeFileSync(local, pkg);
    writeFileSync(`${local}.sha256`, `${sha(pkg)}  pf-v02-export-20261204T010203Z-1a2b3c4d.tar.gz\n`);
    docker('exec', src, 'mkdir', '-p', '/workspace/proj');
    docker('cp', local, `${src}:${PKG_PATH}`);
    docker('cp', `${local}.sha256`, `${src}:${PKG_PATH}.sha256`);
    docker('exec', kiri, 'mkdir', '-p', '-m', '0700', '/root/ws', '/root/ws/v02-import');
    const partPath = `/root/ws/v02-import/.part-${id}`;
    const job = { id, status: 'waiting-pump', source: { kind: 'mac-local', label: 'x', container: srcId, path: PKG_PATH }, package: { name: 'p', size: pkg.length, sha256: sha(pkg) }, partPath };
    const told: string[] = [];
    const received = () => Number(execFileSync('docker', ['exec', kiri, 'sh', '-c', `stat -c %s "$1" 2>/dev/null || echo 0`, '_', partPath], { encoding: 'utf8' }).trim());
    const answer = (status: number, body: unknown): MigrationRelayResult => ({ ok: true, status, body });
    const jobs: PumpJobs = {
      get: async () => answer(200, { job: { ...job, progress: { received: received() } } }),
      list: async () => answer(200, { jobs: [{ ...job, progress: { received: received() } }] }),
      pumped: async (_id, size) => { told.push(`pumped ${size}`); job.status = 'verifying'; return answer(200, { job }); },
      cancel: async () => answer(200, { job }),
    };
    const dockerPath = execFileSync('sh', ['-c', 'command -v docker'], { encoding: 'utf8' }).trim();
    const pump = new LocalMigration({
      docker: dockerPath, sockets: { 'docker-desktop': '/var/run/docker.sock', docker: '/var/run/docker.sock', orbstack: join(dir, 'none.sock'), colima: join(dir, 'none.sock') },
      kiri: ['-H', 'unix:///var/run/docker.sock'], kiriContainer: kiri, jobs, localRunning: () => true, delays: [50],
    });
    const engines = await pump.engines();
    assert.deepEqual(engines.ok && engines.engines.map(engine => engine.id), ['docker-desktop']);
    const containers = await pump.containers('docker-desktop');
    assert.deepEqual(containers.ok && containers.containers.find(row => row.id === srcId), { id: srcId, name: src, image: 'alpine:3', state: 'running', candidate: true });
    const listed = await pump.packages({ engine: 'docker-desktop', container: srcId });
    assert.deepEqual(listed.ok && listed.packages.map(({ path, size, sha256 }) => ({ path, size, sha256 })), [{ path: PKG_PATH, size: pkg.length, sha256: sha(pkg) }]);
    // B already has the first 3 MiB + 7 bytes (an earlier run stopped there).
    execFileSync('docker', ['exec', '-i', kiri, 'sh', '-c', 'cat > "$1"', '_', partPath], { input: pkg.subarray(0, 3 * 1024 * 1024 + 7) });
    assert.equal(await pump.resumeAll(), true);
    await pump.idle(id);
    assert.deepEqual(told, [`pumped ${pkg.length}`]);
    const copied = join(dir, 'copied');
    docker('cp', `${kiri}:${partPath}`, copied);
    assert.equal(sha(readFileSync(copied)), sha(pkg));
    assert.equal(docker('exec', kiri, 'stat', '-c', '%u:%g', partPath), '0:0');
    // The container stopped: a typed path is read through docker cp, and the pump goes on from the offset.
    docker('stop', '-t', '0', src);
    const stoppedList = await pump.packages({ engine: 'docker-desktop', container: srcId, path: PKG_PATH });
    assert.deepEqual(stoppedList.ok && stoppedList.packages.map(({ size, sha256 }) => ({ size, sha256 })), [{ size: pkg.length, sha256: sha(pkg) }]);
    execFileSync('docker', ['exec', '-i', kiri, 'sh', '-c', 'cat > "$1"', '_', partPath], { input: pkg.subarray(0, 5_000_001) });
    job.status = 'waiting-pump';
    told.length = 0;
    assert.deepEqual(await pump.pump({ jobId: id, engine: 'docker-desktop', container: srcId, path: PKG_PATH }), { ok: true });
    await pump.idle(id);
    assert.deepEqual(told, [`pumped ${pkg.length}`]);
    docker('cp', `${kiri}:${partPath}`, `${copied}2`);
    assert.equal(sha(readFileSync(`${copied}2`)), sha(pkg));
  } finally {
    execFileSync('docker', ['rm', '-f', src, kiri], { stdio: 'ignore' });
  }
});

