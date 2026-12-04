// carries: apps/workstation/migrate-v02/export-v02.mjs, apps/workstation/migrate-v02/manifest.schema.json, apps/workstation/migrate-v02/import-v02.mjs
// export-v02.mjs on a bare-metal pf (pf and its daemon straight on the host: no workstation container, no station),
// against a synthetic machine only (fake HOME, fake pf data dir in the Cell layout, fake pf): recognition, the
// workspace and its binding from read-only pf, sessions filtered by workspace, the AIHub always external, credential
// exclusion, the manifest schema — and a round trip into import-v02.mjs (beside this export-v02.mjs, as in a Bundle)
// on a temporary v0.3 workspace with the import tests' fake pf and fake host.
// Run inside a network namespace: unshare -n sh -c 'ip link set lo up && exec node --test …'.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BARE, OTHER_MARKER, PUBLIC_SERVER, SCHEMA, SENTINEL, STEP_MARKER, TEAM_SERVER, bareFlags, gitIn, makeBareMetal, pfCalls, readPackage,
  runExport, schemaErrors, sha,
} from './export-helpers.mjs';
import { fakeHost, pfState } from './import-helpers.mjs';
import { scriptSha256 } from '../export-v02.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const OWN_SHA = scriptSha256();
const roots = [];
function tempRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `pf-export-${tag}-`));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

const NULL_VERSIONS = { image: null, imageBaseLevel: null, imageStage0: null, imagePlatform: null, components: null, bundle: null };
const claudeProject = cwd => cwd.replace(/[^A-Za-z0-9]/g, '-');
const assertClean = (text, what) => {
  assert.ok(!text.includes(SENTINEL), `${what} carries a credential sentinel`);
  assert.ok(!text.includes(OTHER_MARKER), `${what} carries the other workspace's data`);
  assert.ok(!text.includes(STEP_MARKER), `${what} carries a step transcript`);
};

describe('bare-metal pf (no workstation, no station; the AIHub is external)', () => {
  let f, ws, probe, r, pkg, manifest, paths;
  before(() => {
    f = makeBareMetal(tempRoot('bare'));
    ws = realpathSync(f.ws);
    // The export session runs somewhere inside the workspace (here a subdirectory): the registered workspace holding it.
    probe = runExport(f, ['probe', ...bareFlags(f)], { cwd: join(f.ws, 'notes') });
    r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'sessions,files,repos', '--scratch', 'tasks/task-t1', ...bareFlags(f)],
      { cwd: join(f.ws, 'notes') });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    pkg = readPackage(r.json.package);
    manifest = JSON.parse(pkg.members[0].data);
    paths = pkg.members.map(m => m.path);
  });

  it('probe recognises it: the Cell-layout data dir, the registered workspace the cwd lies in, that Cell\'s server and project', () => {
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual(probe.json.source, { environment: 'bare-metal', mode: 'external', project: 'team', server: TEAM_SERVER,
      serverHost: 'hub.example.test', pfVersion: 'v0.3.0-dev.28', versions: NULL_VERSIONS, workspace: ws, home: f.home });
    assert.deepEqual(probe.json.projects, ['team']);
    assert.deepEqual(probe.json.categories.map(c => [c.name, c.available, c.count]), [['sessions', true, 6], ['files', true, 3], ['repos', true, 1],
      ['work-items', false, 0], ['memories', false, 0], ['messages', false, 0], ['capsules', false, 0]]);
    assert.deepEqual(probe.json.sessions, { pi: 3, claude: 3, bytes: probe.json.sessions.bytes, stepTranscripts: 2 });
    assert.deepEqual(probe.json.scratch.map(x => x.id), ['raw/20261201T000000Z-batch-a1', 'tasks/task-t1']);
    assert.equal(probe.json.workItems, null);
  });

  it('packs only this workspace\'s sessions from the operator\'s Pi and Claude stores; step and other-workspace sessions are counted, never listed', () => {
    const byId = Object.fromEntries(manifest.sessions.map(s => [s.id, s]));
    // a Claude session at a capsule's root is a step's; a Pi one there and a Claude one deeper in a capsule are the operator's
    assert.deepEqual(Object.keys(byId).sort(), [BARE.pi, BARE.piNotes, BARE.piCapsule, BARE.claude, BARE.claudeNotes, BARE.claudeDeep].sort());
    assert.equal(byId[BARE.claudeDeep].cwd, join(f.ws, 'capsules', 'team-7', 'repos', 'proj'));
    assert.equal(byId[BARE.pi].cwd, f.ws);
    assert.equal(byId[BARE.pi].truncated, true, 'a live session travels with its complete lines only');
    assert.equal(byId[BARE.piNotes].cwd, join(f.ws, 'notes'));
    assert.equal(byId[BARE.claude].path, `sessions/claude/projects/${claudeProject(f.ws)}/${BARE.claude}.jsonl`);
    assert.deepEqual(byId[BARE.claude].sidecars, [`sessions/claude/projects/${claudeProject(f.ws)}/${BARE.claude}/subagents/agent-b1.jsonl`]);
    assert.equal(byId[BARE.claude].piWeb.name, 'Bare chat');
    assert.ok(manifest.sessions.every(s => s.station === null));
    assert.ok(!paths.some(p => p.includes('other-ws') || p.includes(BARE.claudeStep) || p.includes('/memory/')), paths.join('\n'));
    const ex = manifest.excluded;
    assert.ok(ex.some(e => e.reason === 'other-workspace' && e.path === join(f.home, '.pi', 'agent', 'sessions') && e.count === 1));
    assert.ok(ex.some(e => e.reason === 'other-workspace' && e.path === join(f.home, '.claude', 'projects') && e.count === 1));
    assert.ok(ex.some(e => e.reason === 'step-transcripts' && e.path === join(f.home, '.claude', 'projects') && e.count === 1));
    assert.ok(!ex.some(e => e.reason === 'step-transcripts' && e.path === join(f.home, '.pi', 'agent', 'sessions')), 'pi steps never write to ~/.pi');
    assert.ok(ex.some(e => e.reason === 'step-transcripts' && e.path === join(f.data, 'cells', 'default', 'step-agent-sessions') && e.count === 1));
    assert.ok(ex.some(e => e.reason === 'not-a-session' && e.path === join(f.home, '.claude', 'projects', claudeProject(f.ws), 'memory')));
    assert.ok(!ex.some(e => e.path.includes('other-ws') || e.path.includes(claudeProject(f.other))), 'no path of another workspace is listed');
  });

  it('carries no AIHub record and no capsule; lists the held work items for the resume, from read-only pf', () => {
    assert.equal(manifest.records, null);
    assert.deepEqual(manifest.capsules, []);
    assert.ok(!paths.some(p => p.startsWith('records/') || p.startsWith('capsules/')));
    assert.deepEqual(manifest.selection.categories, { sessions: true, files: true, repos: true, workItems: null, memories: null, messages: null, capsules: null });
    assert.deepEqual(manifest.externalWorkItems, { hubQueried: true, items: [
      { workItemId: 'wi_ext1', slug: 'team#7', project: 'team', status: 'paused', lane: 'develop', step: 'build', paused: true, heldHere: true },
      { workItemId: 'wi_ext2', slug: 'team#9', project: 'team', status: 'blocked', lane: 'review', step: 'verify', paused: false, heldHere: false },
    ] });
    assert.ok(!pkg.tar.includes('secret goal'), 'no work item content travels');
    const calls = pfCalls(f);
    assert.ok(calls.includes('--json cell list') && calls.includes('--json --profile default config list'), calls.join('\n'));
    for (const call of calls) {
      assert.match(call, /^--json (version|ops status|cell list|--profile (default|public) config list|queue --status (running|paused|blocked) --limit 1000|watch wi_ext[12] --once)$/);
    }
    const refused = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'sessions,work-items', '--scratch', 'none', '--out', join(f.root, 'x'), ...bareFlags(f)],
      { cwd: f.ws });
    assert.equal(refused.status, 3);
    assert.equal(refused.json.error.code, 'category-unavailable');
  });

  it('keeps every credential file out (named only), and no secret, step transcript or other workspace\'s byte in package or output', () => {
    const named = new Set(probe.json.excluded.credentials);
    for (const path of [join(f.cfg, 'cli.toml'), join(f.cfg, 'cli-public.toml'), join(f.data, 'cells', 'default', 'machine-key'),
      join(f.data, 'cells', 'public', 'machine-key'), join(f.data, 'cells', 'default', 'step-agent', 'auth.json'),
      join(f.data, 'cells', 'default', 'step-agent', 'models.json'), join(f.home, '.ssh'), join(f.home, '.pi', 'agent', 'auth.json'),
      join(f.home, '.claude', '.credentials.json'), join(f.home, '.claude.json')]) {
      assert.ok(named.has(path), `${path} is named as kept out`);
    }
    assert.ok(manifest.excluded.some(e => e.reason === 'credential' && e.path === join(f.ws, '.env')));
    assertClean(pkg.tar.toString('latin1'), 'the bare-metal package');
    assertClean(r.stdout + r.stderr + probe.stdout + probe.stderr, 'the export output');
    const repo = manifest.repos.find(x => x.path === '.repo/proj');
    assert.equal(repo.reason, 'unpushed');
    assert.deepEqual(repo.remotes, [{ name: 'origin', url: 'https://example.test/proj.git' }]);
  });

  it('writes a package manifest.schema.json accepts, recording the source as bare-metal', () => {
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    assert.deepEqual(manifest.source, { environment: 'bare-metal', mode: 'external', project: 'team', server: TEAM_SERVER, serverHost: 'hub.example.test',
      pfVersion: 'v0.3.0-dev.28', versions: NULL_VERSIONS, workspace: ws, home: f.home });
    assert.deepEqual(paths.filter(p => p.startsWith('files/')).sort(), ['files/.polyforge/workflows/mylane/workflow.yaml', 'files/AGENTS.md', 'files/notes/plan.md']);
    assert.deepEqual(paths.filter(p => p.startsWith('scratch/')), ['scratch/tasks/task-t1/out.log']);
  });

  it('lands by default in the workspace\'s scratch/raw/<UTC>-v02-export-<8hex>/, which the next export never offers as scratch', () => {
    assert.match(r.json.package, new RegExp(`^${ws}/scratch/raw/\\d{8}T\\d{6}Z-v02-export-[0-9a-f]{8}/pf-v02-export-\\d{8}T\\d{6}Z-[0-9a-f]{8}\\.tar\\.gz$`));
    assert.ok(readFileSync(`${r.json.package}.sha256`, 'utf8').startsWith(r.json.sha256));
    const again = runExport(f, ['probe', ...bareFlags(f)], { cwd: f.ws });
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.deepEqual(again.json.scratch.map(x => x.id), ['raw/20261201T000000Z-batch-a1', 'tasks/task-t1']);
    assert.ok(again.json.excluded.counts['export-output'] >= 1);
  });

  it('a cwd in no registered workspace is refused (workspace-unchosen, naming them); --workspace picks one with its own binding', () => {
    const outside = runExport(f, ['probe', ...bareFlags(f)], { cwd: f.root });
    assert.equal(outside.status, 3, outside.stdout);
    assert.equal(outside.json.error.code, 'workspace-unchosen');
    assert.ok(outside.json.error.message.includes(f.ws) && outside.json.error.message.includes(f.other), outside.json.error.message);
    const other = runExport(f, ['probe', ...bareFlags(f), '--workspace', f.other], { cwd: f.root });
    assert.equal(other.status, 0, other.stdout + other.stderr);
    assert.deepEqual([other.json.source.workspace, other.json.source.project, other.json.source.server], [realpathSync(f.other), 'polyforge', PUBLIC_SERVER]);
    assert.deepEqual([other.json.sessions.pi, other.json.sessions.claude], [1, 1]);
  });
});

describe('bare-metal pf: binding edge cases', () => {
  it('pf cannot list the Cells: refused without --workspace; with it the binding is unknown (project and server null)', () => {
    const f = makeBareMetal(tempRoot('bare-nocell'), { cellList: false });
    const refused = runExport(f, ['probe', ...bareFlags(f)], { cwd: f.ws });
    assert.equal(refused.status, 3, refused.stdout);
    assert.equal(refused.json.error.code, 'workspace-unchosen');
    assert.match(refused.json.error.message, /--workspace/);
    const probe = runExport(f, ['probe', ...bareFlags(f), '--workspace', f.ws], { cwd: f.root });
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual([probe.json.source.environment, probe.json.source.project, probe.json.source.server, probe.json.source.serverHost, probe.json.projects],
      ['bare-metal', null, null, null, []]);
  });

  it('a workspace two Cells map: probe leaves the project open and lists both; build needs --project naming one of them', () => {
    const f = makeBareMetal(tempRoot('bare-twice'), { mapTwice: true });
    const probe = runExport(f, ['probe', ...bareFlags(f)], { cwd: f.ws });
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual([probe.json.source.project, probe.json.source.server, probe.json.projects], [null, null, ['polyforge', 'team']]);
    const build = (...extra) => runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--scratch', 'none', '--out', join(f.root, 'out'),
      ...bareFlags(f), ...extra], { cwd: f.ws });
    for (const extra of [[], ['--project', 'nope']]) {
      const refused = build(...extra);
      assert.equal(refused.status, 3, refused.stdout);
      assert.equal(refused.json.error.code, 'project-unchosen');
    }
    const chosen = build('--project', 'polyforge');
    assert.equal(chosen.status, 0, chosen.stdout + chosen.stderr);
    const source = JSON.parse(readPackage(chosen.json.package).members[0].data).source;
    assert.deepEqual([source.project, source.server, source.serverHost], ['polyforge', PUBLIC_SERVER, 'public.example.test']);
  });

  it('a pf data dir without the Cell layout, and no workstation or station, is not recognised', () => {
    const root = tempRoot('bare-none');
    const home = join(root, 'home');
    mkdirSync(join(home, '.local', 'share', 'polyforge'), { recursive: true });
    const r = runExport({ root, home }, ['probe', '--home', home, '--pf', join(root, 'no-pf'), '--aihub-dir', join(root, 'no-aihub'), '--system-root', join(root, 'sys')]);
    assert.equal(r.status, 3, r.stdout);
    assert.equal(r.json.error.code, 'not-workstation');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// round trip: the bare-metal package through import-v02.mjs

/** A Bundle-like kit: import-v02.mjs beside this export-v02.mjs, so the importer accepts this exporter's sha256. */
function kit() {
  const dir = tempRoot('kit');
  copyFileSync(join(here, '..', 'import-v02.mjs'), join(dir, 'import-v02.mjs'));
  copyFileSync(join(here, '..', 'export-v02.mjs'), join(dir, 'export-v02.mjs'));
  return join(dir, 'import-v02.mjs');
}

/** A v0.3 workspace bound (Cell team) to the export's AIHub project, the package uploaded as the host does (MIG-UP). */
function importScene(packagePath) {
  const root = tempRoot('rt');
  const ws = join(root, 'host', 'team');
  mkdirSync(ws, { recursive: true });
  const bytes = readFileSync(packagePath);
  const sha256 = sha(bytes);
  const dir = `v02-import/${sha256.slice(0, 8)}`;
  const name = basename(packagePath);
  mkdirSync(join(ws, dir, 'package'), { recursive: true });
  writeFileSync(join(ws, dir, 'package', name), bytes);
  const tokenFile = join(root, 'state', 'imports', sha256, 'token');
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const importJson = join(ws, dir, 'import.json');
  writeFileSync(importJson, JSON.stringify({ format: 'pf-v02-import/1', importId: sha256, createdAt: new Date().toISOString(), workspace: { path: ws, name: 'team' },
    bindings: [{ profile: 'team', project: 'team' }], dir, package: { path: `${dir}/package/${name}`, name, size: bytes.length, sha256 }, token: tokenFile }));
  const pfStateFile = join(root, 'pf-state.json');
  const pfLog = join(root, 'pf-log.jsonl');
  writeFileSync(pfStateFile, JSON.stringify(pfState(ws, { cells: [{ profile: 'team', state: 'serving', server: TEAM_SERVER }], mappings: { team: { [ws]: 'team' } },
    projects: { team: { repos: [] } } })));
  writeFileSync(pfLog, '');
  const wrapper = join(root, 'pf');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'import-fake-pf.mjs')}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  return {
    root, ws, pkg: { sha256 }, out: join(ws, dir), importJson,
    env: { PATH: process.env.PATH, HOME: root, IMPORT_V02_PF: wrapper, FAKE_PF_STATE: pfStateFile, FAKE_PF_LOG: pfLog },
    calls: () => readFileSync(pfLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    writeToken: (url, host = 'localhost:4615') => writeFileSync(tokenFile, JSON.stringify({ version: 1, importId: sha256, token: 'T'.repeat(43), url, host,
      workspace: ws, expiresAt: Date.now() + 86400000 }), { mode: 0o600 }),
  };
}

function runImport(script, s, command) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [script, command, s.importJson], { env: s.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('exit', code => {
      let out;
      try { out = JSON.parse(stdout); } catch { out = { raw: stdout, stderr }; }
      resolve({ code, out });
    });
  });
}

function everyFile(dir) {
  return readdirSync(dir, { recursive: true }).map(rel => join(dir, rel)).filter(path => statSync(path).isFile());
}

describe('round trip: a bare-metal package imported into a v0.3 workspace', () => {
  it('lands files, sessions, the repository and the chosen scratch, lists the held work items for end-session + submit, writes nothing to AIHub', async t => {
    const f = makeBareMetal(tempRoot('bare-rt'));
    const built = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'sessions,files,repos', '--scratch', 'tasks/task-t1', '--out', join(f.root, 'out'),
      ...bareFlags(f)], { cwd: f.ws });
    assert.equal(built.status, 0, built.stdout + built.stderr);
    const script = kit();
    const s = importScene(built.json.package);

    const preview = await runImport(script, s, 'inspect');
    assert.equal(preview.code, 0, JSON.stringify(preview.out));
    assert.equal(preview.out.source.environment, 'bare-metal');
    assert.equal(preview.out.origin, 'v0.2 裸机 pf 的导出，团队 AIHub（hub.example.test，项目 team）；pf v0.3.0-dev.28');
    assert.deepEqual(preview.out.target.target, { profile: 'team', server: TEAM_SERVER, project: 'team' });
    assert.deepEqual(preview.out.resume.map(x => [x.slug, x.mode]), [['team#7', 'end-session'], ['team#9', 'end-session']]);

    const host = await fakeHost(t, s);
    const applied = await runImport(script, s, 'apply');
    assert.equal(applied.code, 0, JSON.stringify(applied.out));
    assert.equal(readFileSync(join(s.ws, 'AGENTS.md'), 'utf8'), '# team workspace\n');
    assert.equal(readFileSync(join(s.ws, 'notes', 'plan.md'), 'utf8'), 'plan\n');
    assert.ok(existsSync(join(s.ws, '.polyforge', 'workflows', 'mylane', 'workflow.yaml')));
    assert.ok(!existsSync(join(s.ws, '.env')) && !existsSync(join(s.ws, 'capsules')));
    assert.equal(readFileSync(join(s.ws, '.repo', 'proj', 'feature.txt'), 'utf8'), 'unpushed work\n', 'the unpushed commit came back');
    assert.equal(gitIn(join(s.ws, '.repo', 'proj'), 'config', '--get', 'remote.origin.url').trim(), 'https://example.test/proj.git');
    assert.ok(existsSync(join(s.out, 'scratch', 'tasks', 'task-t1', 'out.log')));
    assert.equal(host.sessions.size, 6);
    const posted = host.requests.filter(q => q.method === 'POST');
    const notes = posted.filter(q => q.body.cwd === join(s.ws, 'notes')).map(q => q.body.harness).sort();
    assert.deepEqual(notes, ['claude', 'pi'], 'a session of a workspace subdirectory keeps that directory');
    assert.ok(posted.some(q => q.body.harness === 'claude' && q.body.title === 'Bare chat'));
    const resume = readFileSync(join(s.out, 'RESUME.md'), 'utf8');
    assert.ok(resume.includes('pf --profile team ops end-session wi_ext1') && resume.includes('pf --profile team submit wi_ext1'), resume);
    const writes = s.calls().map(c => c.argv.filter(a => a !== '--json').filter((a, i, list) => a !== '--profile' && list[i - 1] !== '--profile').slice(0, 2).join(' '))
      .filter(v => ['file create', 'file comment', 'file edit', 'remember', 'cancel', 'memory redact', 'submit'].includes(v) || v.startsWith('aihub'));
    assert.deepEqual(writes, [], 'nothing is written to the team AIHub');
    for (const path of everyFile(s.ws)) assertClean(readFileSync(path, 'latin1'), path);
  });
});
