// The live AIHub comparison (polyforge#286 dev.29 B3 acceptance): two real
// Go AIHubs (the AIHub server binary, cmd/aihub, each on its own fresh
// temporary data directory, 127.0.0.1 only), one call list — reads and writes, the signed machine face
// included — run through the frozen Go client (conformance/go/aihubcall/
// runner) against the first and through the TS client against the second;
// the two result lists must match once what a store generates (ids, stamps,
// keys, the data directory) is masked. The Go AIHub verifying the TS
// client's machine signatures is the TS-signs/Go-verifies half on the real
// server.
//
// Opt-in (it builds two Go binaries): PF_CORE_LIVE_AIHUB=1. Run it inside a
// network namespace:
//   unshare -n sh -c 'ip link set lo up && PF_CORE_LIVE_AIHUB=1 exec node --test test/aihub-live.test.ts'
// PF_CORE_LIVE_AIHUB_BIN=<dir> uses prebuilt <dir>/aihub and <dir>/runner.
// It never touches any AIHub but the two it starts and stops.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { repoRoot } from '../../contract/scripts/gen-contract.ts';
import { AihubClient } from '../src/aihub/index.ts';
import { privateKeyFromSeed, publicKeyRaw } from '../src/machinesign/index.ts';
import { invoke, type Call, type Result } from '../../../conformance/aihub-invoke.mts';

const run = promisify(execFile);
const LIVE = process.env.PF_CORE_LIVE_AIHUB === '1';

const SEED = Buffer.from('6c6976652d61696875622d636f6d70617269736f6e2d70663238362d62332121', 'hex');
const MACHINE = 'mach-live-1';
const PUB_B64 = publicKeyRaw(privateKeyFromSeed(SEED)).toString('base64');

type Step = Call & { as?: 'admin' | 'anon' | 'bogus' };
const s = (as: Step['as'], call: string, ...args: unknown[]): Step => ({ as, call, args });
const a = (call: string, ...args: unknown[]): Step => s('admin', call, ...args);

/** The call list: every read and write the client has that a fresh store can answer meaningfully. */
const STEPS: Step[] = [
  a('Me'),
  s('anon', 'Me'),
  s('bogus', 'Me'),
  a('ListUsers'),
  a('GetUser', 'usr_root'),
  a('CreateProject', { name: 'p1', description: 'live <&>', repos: [{ name: 'repo-a', url: 'https://example.invalid/acme/repo-a.git' }] }),
  a('CreateProject', { name: 'p1' }),
  a('GetProject', 'p1'),
  a('ListProjects', false),
  a('ListProjects', true),
  a('PatchProject', 'p1', { description: 'patched' }),
  a('CreateWorkItem', { project: 'p1', goal: 'first <goal>', content: 'body & more', labels: ['b', 'a'], priority: 'high', attrs: { z: 1, a: { n: [1.5, 'x'] } } }),
  a('CreateWorkItem', { project: 'p1', goal: 'second', bundle_name: 'develop' }),
  a('CreateWorkItem', { project: 'p1', goal: 'third', milestone: 'm1' }),
  a('CreateWorkItem', { project: 'p1', goal: 'blocked by a plain ticket', after: ['p1#1'] }),
  a('CreateWorkItem', { project: 'p1', goal: 'child of a slug', parent_id: 'p1#1' }),
  a('CreateWorkItem', { project: 'nope', goal: 'no project' }),
  a('GetWorkItem', 'p1#1'),
  a('GetWorkItemRaw', 'p1%231'),
  a('GetWorkItemRaw', 'p1#99'),
  a('GetWorkItemEvents', 'p1#1'),
  a('PatchWorkItem', 'p1#1', { goal: 'first, patched', labels: ['c'] }),
  a('PatchWorkItem', 'p1#1', { attrs: { x: 1 } }),
  a('AddComment', 'p1#1', { body: 'a comment <b>' }),
  a('ListWorkItemsRaw', 'p1', '', 0),
  a('ListWorkItemsRaw', 'p1', 'queued', 1),
  a('ListWorkItems', { Project: 'p1' }),
  a('ListWorkItemsFilteredRaw', { Project: 'p1', Attrs: ['z:1'] }),
  a('ListWorkItemsFilteredRaw', { Project: 'p1', Bundle: 'develop', Limit: 1 }),
  a('ListWorkItemSummariesRaw', { Project: 'p1' }),
  a('ListChildren', 'p1#1'),
  a('Queue', 'p1'),
  a('ReadyQueueRaw', 'p1'),
  a('DependenciesRaw', 'p1#2'),
  a('AddDependency', 'p1#2', 'p1#3', 'blocks'),
  a('AddDependency', 'p1#3', 'p1#2', 'blocks'),
  a('AddDependency', 'p1#1', 'p1#3', 'follows_up'),
  a('DependenciesRaw', 'p1#3'),
  a('RemoveDependency', 'p1#2', 'p1#3', 'blocks'),
  a('RemoveDependency', 'p1#1', 'p1#3', 'follows_up'),
  a('DependenciesRaw', 'p1#3'),
  a('SearchMemories', 'p1', '', '', null, 0, '', 'updated', '', ''),
  a('SearchMemories', 'p1', 'landing lock', 'doc.design', ['a'], 5, 'any', '', '', 'step'),
  a('GetMemory', 'mem_nope'),
  a('GetMemoryContent', 'mem_nope'),
  a('Heartbeat', { machine_id: MACHINE, runtime_version: '0.3.0-dev.29', live_wi_ids: [], public_key: PUB_B64, role: 'interactive' }),
  a('Heartbeat', { machine_id: MACHINE, runtime_version: '0.3.0-dev.29', live_wi_ids: ['p1#1'] }),
  a('ListMachinesRaw'),
  a('WriteAttrs', 'p1#1', { key: 'landing', value: { pr: 'https://example.invalid/pr/1' } }),
  a('WriteAttrs', 'p1#1', { key: 'landing', value: 2, if: { landing: null } }),
  a('GetWorkItem', 'p1#1'),
  a('Inbox', 'queries', 1000),
  a('SessionClaim', { work_item_id: 'p1#2', session_id: 'sess-draft', machine_id: MACHINE }),
  a('TransitionWorkItem', 'p1#2', { from: 'draft', to: 'ready', note: 'filed' }),
  a('TransitionWorkItem', 'p1#2', { from: 'draft', to: 'ready' }),
  a('SessionClaim', { work_item_id: 'p1#2', session_id: 'sess-live', machine_id: MACHINE }),
  a('SessionClaim', { work_item_id: 'p1#2', session_id: 'sess-other', machine_id: MACHINE }),
  a('SessionVerify', 'p1#2', 'sess-live'),
  a('SessionVerify', 'p1#2', 'sess-other'),
  a('LookupLease', 'req-1', 'p1#2'),
  a('AcquireLease', 'landing', { repo: 'repo-a', branch: 'main', request_id: 'req-1', work_item: 'p1#2' }),
  a('AcquireLease', 'landing', { repo: 'repo-a', branch: 'main', request_id: 'req-2', work_item: 'p1#2' }),
  a('ProgressQuery', 'p1#2', ''),
  a('SessionEnd', 'p1#2', { session_id: 'sess-live', status: 'paused', clean_pause: true, head_sha: 'abc' }),
  a('SessionAttach', 'p1#2', { work_item_id: 'p1#2', session_id: 'sess-live', machine_id: MACHINE }),
  a('SessionEnd', 'p1#2', { session_id: 'sess-live', status: 'paused', clean_pause: true }),
  a('ForceEndSession', 'p1#2', 'owner recovery <test>'),
  a('ForceEndSession', 'p1#1', 'nothing held'),
  a('ResumeParkedWorkItem', 'p1#1', { to: 'ready' }),
  a('WrapWorkItem', 'p1#1', { note: 'done' }),
  a('CancelWorkItem', 'p1#3'),
  a('CancelWorkItem', 'p1#2'),
  a('GetWorkItemEvents', 'p1#2'),
  a('CreateUser', { display_name: 'Ann', email: 'ann@example.invalid', user_type: 'human', role: 'writer' }),
  a('SearchUsers', 'Ann'),
  a('CreateApiKey', { user_id: 'usr_root', name: 'second' }),
  a('ListApiKeys'),
  a('ProjectContacts', 'p1'),
  a('ProjectContactsWithCaller', 'p1'),
  a('ListConversations'),
  a('SendMessage', { to: 'usr_root', text: 'hi' }),
  a('CreateGroup', { name: 'g1', members: [] }),
  a('DeactivateProject', 'p1'),
  a('CreateWorkItem', { project: 'p1', goal: 'after deactivate' }),
  a('ListProjects', false),
  a('RestoreProject', 'p1'),
  a('DeleteProject', 'p1', true),
  a('Backup'),
  a('Do', 'GET', '/api/v1/nope', null),
  a('DoNoOut', 'DELETE', '/api/v1/work-items/p1%231', null),
  s('anon', 'GetWorkItemRaw', 'p1#1'),
  s('anon', 'SignedDo', 'POST', '/api/v1/machines/heartbeat', {}),
  a('DeleteProject', 'p1', false),
  a('GetProject', 'p1'),
];

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
  const port = (srv.address() as { port: number }).port;
  await new Promise((res) => srv.close(res));
  return port;
}

interface Hub {
  dir: string;
  url: string;
  key: string;
  proc: ChildProcess;
}

async function startHub(aihub: string, root: string, name: string): Promise<Hub> {
  const dir = join(root, name);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const proc = spawn(aihub, ['--data-dir', dir, '--listen', `127.0.0.1:${port}`], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  proc.stderr!.on('data', (d) => (log += d));
  const keyPath = join(dir, 'bootstrap-admin.key');
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (existsSync(keyPath)) {
      const key = readFileSync(keyPath, 'utf8').trim();
      if (key) {
        try {
          await new AihubClient(url, key, { timeoutMs: 1000 }).me();
          return { dir, url, key, proc };
        } catch {
          // not serving yet
        }
      }
    }
    if (Date.now() > deadline || proc.exitCode !== null) {
      proc.kill('SIGKILL');
      throw new Error(`aihub ${name} did not come up:\n${log}`);
    }
    await new Promise((res) => setTimeout(res, 50));
  }
}

async function stopHub(h: Hub): Promise<void> {
  if (h.proc.exitCode !== null) return;
  const exited = new Promise((res) => h.proc.once('exit', res));
  h.proc.kill('SIGTERM');
  const t = setTimeout(() => h.proc.kill('SIGKILL'), 10_000);
  await exited;
  clearTimeout(t);
}

/** Masks what a store generates: ids, stamps, keys, durations, the data directory. */
function normalize(results: Result[], dataDir: string): string[] {
  const ids = new Map<string, string>();
  return results.map((r) => {
    let t = JSON.stringify(r, (k, v) => (k === 'b64' && typeof v === 'string' ? Buffer.from(v, 'base64').toString('utf8') : v));
    t = t.replaceAll(dataDir, '<data>');
    t = t.replace(/\d{4}-\d{2}-\d{2}T\d{2}[:_]\d{2}[:_]\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, '<ts>');
    t = t.replace(/\b(?:pf_k1_|pfk_)[A-Za-z0-9_-]{8,}/g, (m) => (ids.has(m) ? ids.get(m)! : (ids.set(m, `<key${ids.size}>`), ids.get(m)!)));
    // a page cursor encodes a stamp and an id
    t = t.replace(/(\\"next_cursor\\":\\")[^\\"]+/g, '$1<cursor>');
    // AIHub's ids (core.NewID prefixes); usr_root is the bootstrap admin's fixed id
    t = t.replace(/\b(?!usr_root\b)(?:conv|key|mem|msg|prj|q|usr|wi|wic)_[0-9a-zA-Z]{6,}\b/g, (m) => (ids.has(m) ? ids.get(m)! : (ids.set(m, `<id${ids.size}>`), ids.get(m)!)));
    t = t.replace(/(\\"(?:queued_ms|heartbeat_age_seconds)\\":)\d+/g, '$1<n>');
    // a lease grant's plaintext token
    t = t.replace(/(\\"token\\":\\")[^\\"]+/g, '$1<token>');
    // a minted key's one-time plaintext
    t = t.replace(/(\\"plain\\":\\")[0-9a-f]{32,}/g, '$1<plain>');
    return t;
  });
}

test('live AIHub: the TS client and the frozen Go client get the same results from the same Go AIHub', { skip: !LIVE && 'PF_CORE_LIVE_AIHUB=1 runs it (builds aihub and the Go runner)', timeout: 300_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'pf-core-live-aihub-'));
  const hubs: Hub[] = [];
  try {
    let bin = process.env.PF_CORE_LIVE_AIHUB_BIN;
    if (!bin) {
      bin = join(root, 'bin');
      const env = { ...process.env, GOWORK: 'off', GOFLAGS: '-mod=readonly', GOPROXY: 'off' };
      await run('go', ['build', '-o', join(bin, 'aihub'), './cmd/aihub'], { cwd: repoRoot, env });
      await run('go', ['build', '-o', join(bin, 'runner'), './conformance/go/aihubcall/runner'], { cwd: repoRoot, env });
    }
    const goHub = await startHub(join(bin, 'aihub'), root, 'hub-go');
    hubs.push(goHub);
    const tsHub = await startHub(join(bin, 'aihub'), root, 'hub-ts');
    hubs.push(tsHub);

    // the Go client against the first hub
    const keyFile = join(root, 'go-admin.key');
    writeFileSync(keyFile, goHub.key, { mode: 0o600 });
    const child = execFile(join(bin, 'runner'), ['--base', goHub.url, '--key-file', keyFile, '--machine-id', MACHINE, '--seed-hex', SEED.toString('hex')], { maxBuffer: 64 << 20 });
    child.stdin!.end(JSON.stringify(STEPS));
    let out = '';
    child.stdout!.on('data', (d) => (out += d));
    let err = '';
    child.stderr!.on('data', (d) => (err += d));
    const code = await new Promise((res) => child.on('exit', res));
    assert.equal(code, 0, `runner failed: ${err}`);
    const goResults = JSON.parse(out) as Result[];

    // the TS client against the second
    const admin = new AihubClient(tsHub.url, tsHub.key);
    admin.setMachineIdentity(MACHINE, privateKeyFromSeed(SEED));
    const clients = { admin, anon: new AihubClient(tsHub.url, ''), bogus: new AihubClient(tsHub.url, 'pf_k1_bogusbogusbogusbogus') };
    const tsResults: Result[] = [];
    for (const st of STEPS) tsResults.push(await invoke(clients[st.as ?? 'admin'], st));

    assert.equal(tsResults.length, STEPS.length);
    const g = normalize(goResults, goHub.dir);
    const t = normalize(tsResults, tsHub.dir);
    const diffs = STEPS.map((st, i) => (g[i] === t[i] ? '' : `#${i} ${st.as} ${st.call}:\n  go ${g[i]}\n  ts ${t[i]}`)).filter(Boolean);
    assert.equal(diffs.length, 0, diffs.join('\n'));
    // the comparison means something: most calls succeed, the signed ones included
    const oks = goResults.filter((r) => 'ok' in r).length;
    assert.ok(oks >= STEPS.length / 2, `only ${oks}/${STEPS.length} calls succeeded`);
    for (const i of [STEPS.findIndex((x) => x.call === 'Heartbeat'), STEPS.findIndex((x) => x.call === 'WriteAttrs')]) {
      assert.ok('ok' in tsResults[i]!, `the Go AIHub refused the TS client's signed ${STEPS[i]!.call}: ${JSON.stringify(tsResults[i])}`);
    }
    if (process.env.PF_CORE_LIVE_AIHUB_REPORT) writeFileSync(process.env.PF_CORE_LIVE_AIHUB_REPORT, JSON.stringify({ steps: STEPS.length, ok: oks, go: g, ts: t }, null, 1));
  } finally {
    for (const h of hubs) await stopHub(h);
    rmSync(root, { recursive: true, force: true });
  }
});
