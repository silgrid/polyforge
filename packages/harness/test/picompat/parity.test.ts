// Parity of the merged self-check with the two implementations it replaces (polyforge#286 dev.29 HX2, cut-list
// M3): V's createPiExtensions (apps/workstation/service/pi-extensions.ts) side by side on the same fake Pi and the
// same Bundle, and Go's piEmbeddedResourceDigest (conformance/go/hx2xval) on the same trees — the step agent's
// embedded resources included.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createPiSelfCheck, extensionTreeDigest } from '@polyforge/harness/picompat';
import { createPiExtensions } from '../../../../apps/workstation/service/pi-extensions.ts';
import { repoRoot } from '../frame/helpers.ts';
import { bundled, setup } from './helpers.ts';

const T = { timeout: 120_000 };

test('V parity: the same launch, state and Settings wording for every case V tests', T, async t => {
  const cases: Record<string, string>[] = [
    {},
    { subagents: 'export default BROKEN' },
    { subagents: '// HELLO subagents 1 Agent' },
    { 'bg-tasks': '// no handshake' },
    { 'bg-tasks': '// HELLO bg-tasks 2 bg_run,bg_status,bg_output,bg_stop,bg_kill' },
    { subagents: '// HELLO subagents 2 Task' },
  ];
  for (const contents of cases) {
    const v = await setup(t, contents);
    const ours = await setup(t, contents);
    const vChecks = createPiExtensions({ root: v.root, disabled: () => [] });
    const mine = createPiSelfCheck({ set: { root: ours.root, extensions: bundled, label: 'Bundle 的 pi-extensions' } });
    const vLaunch = await vChecks.launch(v.binary);
    const myLaunch = await mine.launch(ours.binary);
    const strip = (launch: typeof vLaunch, root: string) => launch && { ...launch, args: launch.args.map(arg => arg.replace(dirname(dirname(root)), '<dir>')) };
    assert.deepEqual(strip(myLaunch, ours.root), strip(vLaunch, v.root), JSON.stringify(contents));
    const vStatus = vChecks.status(v.binary);
    const myStatus = await mine.status(ours.binary);
    const unroot = (s: object) => JSON.parse(JSON.stringify(s));
    assert.deepEqual(unroot(myStatus), unroot(vStatus), JSON.stringify(contents));
    // the same Pi invocation (paths aside) and the same environment names
    const [vRun] = await v.runs();
    const [myRun] = await ours.runs();
    assert.deepEqual(myRun!.args.map(a => a.replace(dirname(dirname(ours.root)), '<dir>')), vRun!.args.map(a => a.replace(dirname(dirname(v.root)), '<dir>')));
    assert.deepEqual(Object.keys(myRun!.env).sort(), Object.keys(vRun!.env).sort());
  }
  // a Bundle without its directory, and the timeout's wording
  const { dir, binary } = await setup(t);
  assert.deepEqual(await createPiSelfCheck({ set: { root: join(dir, 'absent'), extensions: bundled, label: 'Bundle 的 pi-extensions' } }).status(binary), { state: 'pending' });
  const vMissing = createPiExtensions({ root: join(dir, 'absent'), disabled: () => [] });
  const myMissing = createPiSelfCheck({ set: { root: join(dir, 'absent'), extensions: bundled, label: 'Bundle 的 pi-extensions' } });
  await vMissing.launch(binary);
  await myMissing.launch(binary);
  assert.deepEqual(await myMissing.status(binary), vMissing.status(binary));
  const hang = { subagents: '// HELLO subagents 2 Agent,steer_subagent,get_subagent_result HANG' };
  const vh = await setup(t, hang);
  const mh = await setup(t, hang);
  const vHang = createPiExtensions({ root: vh.root, timeoutMs: 400, disabled: () => [] });
  const myHang = createPiSelfCheck({ set: { root: mh.root, extensions: bundled }, timeoutMs: 400 });
  await vHang.launch(vh.binary);
  await myHang.launch(mh.binary);
  assert.deepEqual(await myHang.status(mh.binary), vHang.status(vh.binary));
});

let tool: string | undefined;
function hx2xval(args: string[]): string {
  if (!tool) {
    const dir = spawnSync('mktemp', ['-d', '/tmp/hx2xval-XXXXXX'], { encoding: 'utf8' }).stdout.trim();
    tool = `${dir}/hx2xval`;
    const built = spawnSync('go', ['build', '-o', tool, './conformance/go/hx2xval'], { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, GOWORK: 'off' } });
    assert.equal(built.status, 0, `go build hx2xval: ${built.stderr}`);
    process.once('exit', () => spawnSync('rm', ['-rf', dir]));
  }
  const r = spawnSync(tool, args, { encoding: 'utf8' });
  assert.equal(r.status, 0, `hx2xval ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('Go parity: the tree digest equals piEmbeddedResourceDigest\'s algorithm, and the Go pf\'s embedded step resources (Go TestEmbeddedResourceDigest)', T, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hx2-digest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // nested directories, names that sort differently by byte and by locale, an empty file, binary bytes
  const files: Record<string, string | Buffer> = {
    'b.ts': 'b', 'B.ts': 'B', 'a/z.md': '', 'a/b/c.ts': 'deep\n', 'é.txt': 'accent', 'Z/x': Buffer.from([0, 255, 10, 128]),
  };
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), body);
  }
  assert.equal(await extensionTreeDigest(dir), hx2xval(['digest', dir]));
  await writeFile(join(dir, 'a', 'b', 'c.ts'), 'deeper\n');
  assert.equal(await extensionTreeDigest(dir), hx2xval(['digest', dir]));
  // the Go pf's embedded step agent resources: the same files copied out of the source tree give its digest
  const embedded = JSON.parse(hx2xval(['embedded'])) as { digest: string; files: string[] };
  assert.deepEqual(embedded.files, ['agents/worker.md', 'extensions/guard/index.ts', 'extensions/guard/rules.ts',
    'extensions/subagent/SOURCE.md', 'extensions/subagent/agents.ts', 'extensions/subagent/index.ts']);
  const step = join(dir, 'step');
  for (const file of embedded.files) {
    await mkdir(dirname(join(step, file)), { recursive: true });
    await copyFile(join(repoRoot, 'internal/polyforge/runtime/stepagentassets', file), join(step, file));
  }
  assert.equal(await extensionTreeDigest(step), embedded.digest);
  await assert.rejects(extensionTreeDigest(join(dir, 'absent')), { code: 'ENOENT' });
});
