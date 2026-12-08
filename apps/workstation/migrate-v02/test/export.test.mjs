// export-v02.mjs against a fake v0.2.4 workstation (fake HOME, fake pf, the v0.2.4 AIHub DDL) in both modes, and a fake
// v0.3 host (station state, built-in AIHub with the current DDL).
// Run: node --test workstation/migrate-v02/test/export.test.mjs
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { parseSnapshot } from '../../service/env-declaration.ts';
import {
  ALL_LOCAL, CLAUDE_ID, FAKE_IMAGE, GIT_ONLY, LONG_REL, PI_ID, PI_ID2, SCHEMA, SENTINEL, STEP_MARKER, V03, gitEnv, gitIn, hostFlags, jsonl, locationFlags,
  answer, makeV03Host, makeWorkstation, pfCalls, readPackage, runExport, schemaErrors, setStatus, sha,
} from './export-helpers.mjs';
import {
  headerBlocks, isCredentialPath, paxRecord, readAihub, scriptSha256, stripUserinfo, verifyPackage,
} from '../export-v02.mjs';

const roots = [];
function tempRoot(tag) {
  const dir = mkdtempSync(join(tmpdir(), `pf-export-${tag}-`));
  roots.push(dir);
  return dir;
}
after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

const OWN_SHA = scriptSha256();
const SELECTED = ['raw/20261201T000000Z-batch-a1', 'loose.txt', 'sessions/20261203T000000Z-s2:docs'];
const S2 = 'sessions/20261203T000000Z-s2';

function assertNoSecrets(text, what) {
  assert.ok(!text.includes(SENTINEL), `${what} carries a credential sentinel`);
}

function memberMap(pkg) {
  return new Map(pkg.members.map(m => [m.path, m]));
}

function bundleFile(dir, member) {
  const path = join(dir, member.path.replaceAll('/', '_'));
  writeFileSync(path, member.data);
  return path;
}

describe('unit pieces', () => {
  it('is one file on the Node standard library only, with no network module', () => {
    const source = readFileSync(new URL('../export-v02.mjs', import.meta.url), 'utf8');
    const specifiers = [...source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm), ...source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
    assert.ok(specifiers.length > 5);
    for (const spec of specifiers) assert.match(spec, /^node:/, spec);
    for (const banned of ['node:http', 'node:https', 'node:net', 'node:tls', 'node:dgram', 'node:http2', 'node:dns']) assert.ok(!specifiers.includes(banned), banned);
    assert.ok(!/\bfetch\s*\(|WebSocket|XMLHttpRequest/.test(source), 'no fetch/WebSocket');
  });

  it('answers a usage error (exit 2) for an unknown command or flag', () => {
    const root = tempRoot('usage');
    for (const args of [['export'], ['push', '--package', 'x'], ['probe', '--bogus'], ['build', '--scratch']]) {
      const r = spawnSync(process.execPath, [new URL('../export-v02.mjs', import.meta.url).pathname, ...args], { encoding: 'utf8', cwd: root });
      assert.equal(r.status, 2, args.join(' '));
      assert.equal(JSON.parse(r.stdout).error.code, 'usage');
    }
  });

  it('pax records carry their own exact length, across digit-count boundaries', () => {
    for (const value of ['a', 'x'.repeat(90), 'y'.repeat(91), 'z'.repeat(992), '中文'.repeat(40)]) {
      const record = paxRecord('path', value);
      const declared = Number(record.toString('utf8').split(' ', 1)[0]);
      assert.equal(declared, record.length);
      assert.ok(record.toString('utf8').endsWith(`path=${value}\n`));
    }
  });

  it('long or non-ASCII names get a pax header; short ASCII names do not', () => {
    assert.equal(headerBlocks('files/a.txt', 3, 0o644, 0).length, 1);
    assert.equal(headerBlocks('files/中文.md', 3, 0o644, 0).length, 4);
    assert.equal(headerBlocks(`files/${'n'.repeat(120)}`, 3, 0o644, 0).length, 4);
  });

  it('credential names are recognised wherever they sit in an export root', () => {
    for (const rel of ['.env', 'app/.env.local', 'certs/server.pem', 'a/b.key', 'deploy/id_rsa', 'x/id_ed25519.pub', '.ssh/config',
      'h/.ssh/known_hosts', '.config/gh/hosts.yml', '.config/polyforge/cli-public.toml', '.claude/settings.json',
      'p/.claude/settings.local.json', '.pi/agent/auth.json', 'u/.pi/agent/models.json', '.git-credentials', '.netrc', '.npmrc',
      '.pypirc', 'cells/x/machine-key', 'bootstrap-admin.key', '.claude.json', '.credentials.json', '.docker/config.json']) {
      assert.equal(isCredentialPath(rel), true, rel);
    }
    for (const rel of ['README.md', 'auth.json', 'src/models.json', 'settings.json', 'docs/env.md', 'keys/notes.txt', 'config.json',
      '.config/polyforge/notes.toml', '.pi/settings.json']) {
      assert.equal(isCredentialPath(rel), false, rel);
    }
  });

  it('remote URLs lose their secret part only', () => {
    assert.equal(stripUserinfo(`https://user:${SENTINEL}@example.test/p.git`), 'https://example.test/p.git');
    assert.equal(stripUserinfo(`https://${SENTINEL}@example.test/p.git`), 'https://example.test/p.git');
    assert.equal(stripUserinfo('ssh://git:pw@host/p.git'), 'ssh://git@host/p.git');
    assert.equal(stripUserinfo('git@github.com:o/p.git'), 'git@github.com:o/p.git');
    assert.equal(stripUserinfo('/srv/git/p.git'), '/srv/git/p.git');
  });
});

describe('reading the AIHub', () => {
  const ddl = readFileSync(new URL('./export-fixtures/v024-ddl.sql', import.meta.url), 'utf8');
  const seed = db => {
    db.exec(`PRAGMA journal_mode=WAL; ${ddl}`);
    db.prepare("INSERT INTO users VALUES ('u1','One',NULL,'human','writer','t')").run();
    db.prepare("INSERT INTO projects (id,name,created_at,updated_at) VALUES ('p1','workstation','t','t')").run();
    db.prepare("INSERT INTO work_items (id,seq,project_id,goal,status,reporter,created_at,updated_at) VALUES ('wi_1',1,'p1','g','paused','u1','t','t')").run();
  };

  it('reads one read-only snapshot: a write committed between two of its reads is not seen', () => {
    const src = join(tempRoot('snap'), 'aihub.db');
    const writer = new DatabaseSync(src);
    seed(writer);
    const late = "INSERT INTO work_items (id,seq,project_id,goal,status,reporter,created_at,updated_at) VALUES ('wi_late',2,'p1','g','queued','u1','t','t')";
    const records = readAihub(src, new Set(['work-items']), { between: () => writer.exec(late) });
    assert.deepEqual(records.workItems.map(w => w.id), ['wi_1']);
    assert.deepEqual(readAihub(src, new Set(['work-items'])).workItems.map(w => w.id), ['wi_1', 'wi_late']);
    writer.close();
  });

  it('never sees another connection\'s open write', () => {
    const src = join(tempRoot('snap2'), 'aihub.db');
    const writer = new DatabaseSync(src);
    seed(writer);
    writer.exec("BEGIN IMMEDIATE; INSERT INTO users VALUES ('u2','uncommitted',NULL,'human','writer','t');");
    const records = readAihub(src, new Set(['work-items', 'memories', 'messages']));
    writer.exec('COMMIT');
    assert.deepEqual(records.users.map(u => u.id), ['u1']);
    writer.close();
  });
});

describe('local mode (built-in AIHub)', () => {
  let f;
  before(() => { f = makeWorkstation(tempRoot('local'), 'local'); });

  it('probe prints metadata only: mode, sessions, open work items with lane/step/capsule, scratch entries, credentials by name', () => {
    const r = runExport(f, ['probe', ...locationFlags(f)]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const p = r.json;
    assert.equal(p.ok, true);
    assert.equal(p.exporter.sha256, OWN_SHA);
    assert.deepEqual(p.source, { environment: 'v0.2-workstation', mode: 'local', project: 'workstation', server: 'http://127.0.0.1:8420',
      serverHost: '127.0.0.1', pfVersion: 'v0.2.4', versions: { image: 'v0.2.4', imageBaseLevel: null, imageStage0: null, imagePlatform: null, components: 'v0.2.4', bundle: null }, workspace: f.ws, home: f.home });
    assert.deepEqual(p.daemon, { reachable: true, auto: false, running: 0, pending: 0,
      jobs: [{ workItemId: 'wi_paused', slug: 'workstation#1', status: 'paused' }] });
    assert.deepEqual(p.categories.map(c => [c.name, c.available, c.count]), [['sessions', true, 3], ['files', true, 8], ['repos', true, 6],
      ['work-items', true, 6], ['memories', true, 2], ['messages', true, 1], ['capsules', true, 1]]);
    assert.ok(p.categories.find(c => c.name === 'sessions').bytes > 0);
    assert.equal(p.sessions.pi, 2);
    assert.equal(p.sessions.claude, 1);
    assert.equal(p.sessions.stepTranscripts, 2);
    assert.deepEqual(p.workItems.open.map(w => [w.slug, w.status, w.lane, w.step, w.capsule.exists, w.capsule.refs]), [
      ['workstation#1', 'paused', 'develop', 'build', true, 3],
      ['workstation#2', 'running', 'develop', null, true, 3],
      ['workstation#3', 'draft', null, null, false, 0],
      ['workstation#4', 'parked', 'develop', null, true, 0],
    ]);
    assert.equal(p.workItems.closed, 1);
    assert.equal(p.workItems.otherProjectsOpen, 1);
    assert.deepEqual(p.memories, { active: 2 });
    assert.deepEqual(p.scratch.map(s => s.id), ['loose.txt', 'raw/20261201T000000Z-batch-a1', 'sessions/20261202T000000Z-s1', 'sessions/20261203T000000Z-s2', 'tasks/task-t1']);
    // v2: each entry's two modes and what is excluded as rebuildable; raw batches suggest documents only
    const s2 = p.scratch.find(s => s.id === 'sessions/20261203T000000Z-s2');
    assert.deepEqual([s2.suggested, s2.files, s2.docs.files], ['full', 4, 3], 'a report under logs/ is a document, the raw log beside it is not');
    assert.ok(s2.rebuildable.files > 6, 'node_modules, dist, two logs, an archive, the declared rebuild dir and the clone');
    assert.equal(p.scratch.find(s => s.id === 'raw/20261201T000000Z-batch-a1').suggested, 'docs');
    assert.equal(p.scratch.find(s => s.id === 'tasks/task-t1').files, 0, 'a log is rebuildable');
    assert.ok(p.rebuildable.files >= 8 && p.rebuildable.bytes > 0);
    assert.equal(p.excluded.rebuildable, undefined, 'one key path for rebuildable: the top level, as in the manifest');
    assert.ok(p.scratch.find(s => s.id === 'tasks/task-t1').ageDays >= 10);
    assert.equal(p.excluded.counts['export-output'], 1);
    for (const name of ['auth.json', '.credentials.json', 'cli.toml', '.ssh', 'machine-key', 'bootstrap-admin.key']) {
      assert.ok(p.excluded.credentials.some(path => path.endsWith(name)), `credential ${name} listed by name`);
    }
    assert.deepEqual(p.repos.map(x => [x.path, x.location, x.reason, x.into]), [
      ['.repo/clean', 'repo-dir', 'all-pushed-clean', null], ['.repo/proj', 'repo-dir', 'unpushed', null],
      ['capsules/workstation-1', 'capsule', 'all-pushed-clean', null], ['capsules/workstation-1/repos/proj', 'capsule', 'worktree', '.repo/proj'],
      ['scratch/sessions/20261203T000000Z-s2/proj-copy', 'scratch', 'unpushed', '.repo/proj'], ['tools/sub', 'nested', 'no-remote', null]]);
    assert.deepEqual(p.credentials.filter(c => c.source === 'declared'), [{ name: 'github-ssh', purpose: 'push to the git host', source: 'declared' }]);
    for (const name of ['pi-provider', 'claude', 'aihub', 'ssh']) assert.ok(p.credentials.some(c => c.name === name && c.source === 'found'), name);
    assert.deepEqual(p.environment, { tools: 5, systemPackages: 2, images: 1, harnesses: ['claude', 'pi'], unavailable: [] });
    assertNoSecrets(r.stdout + r.stderr, 'probe output');
    assert.ok(!r.stdout.includes('hello pi') && !r.stdout.includes('paused goal'), 'probe prints no content');
    assert.deepEqual([...new Set(pfCalls(f))].sort(), ['--json ops status', '--json version']);
  });

  it('build refuses without the pinned sha, without a category or scratch decision, with unknown ids — and writes nothing', () => {
    const out = join(f.root, 'refused');
    const cases = [
      [[], 'sha-mismatch'],
      [['--expect-sha', '0'.repeat(64), '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'none'], 'sha-mismatch'],
      [['--expect-sha', OWN_SHA, '--harness', 'none', '--scratch', 'none'], 'categories-unchosen'],
      [['--expect-sha', OWN_SHA, '--categories', 'sessions,photos', '--harness', 'none', '--scratch', 'none'], 'category-unknown'],
      [['--expect-sha', OWN_SHA, '--categories', 'sessions,capsules', '--harness', 'none', '--scratch', 'none'], 'category-conflict'],
      [['--expect-sha', OWN_SHA, '--categories', ALL_LOCAL], 'scratch-unchosen'],
      [['--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'raw/nope'], 'scratch-unknown'],
      [['--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'loose.txt:some'], 'scratch-mode'],
    ];
    for (const [args, code] of cases) {
      const r = runExport(f, ['build', ...args, '--out', out, ...locationFlags(f)]);
      assert.equal(r.status, 3, `${code}: ${r.stdout}`);
      assert.equal(r.json.error.code, code);
      assert.equal(existsSync(out), false, `${code} wrote nothing`);
    }
  });

  it('with capsules chosen, build refuses while auto-pull is on, a job runs or a submit waits; --allow-running skips the live capsule', () => {
    const out = join(f.root, 'busy');
    const base = { machine_id: 'm1', auto: false, jobs: [], queue: { pending: 0, running: 0 } };
    const cases = [
      [{ ...base, auto: true }, 'auto-on'],
      [{ ...base, jobs: [{ work_item_id: 'wi_paused', slug: 'workstation#1', status: 'running' }] }, 'jobs-running'],
      [{ ...base, jobs: [{ work_item_id: 'wi_paused', slug: 'workstation#1', status: 'claiming' }] }, 'jobs-running'],
      [{ ...base, queue: { pending: 1, running: 0 } }, 'queue-pending'],
    ];
    try {
      for (const [status, code] of cases) {
        setStatus(f, status);
        const r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'none', '--out', out, ...locationFlags(f)]);
        assert.equal(r.status, 3, `${code}: ${r.stdout}`);
        assert.equal(r.json.error.code, code);
        assert.equal(existsSync(out), false);
      }
      setStatus(f, cases[1][0]);
      const r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'none', '--allow-running', '--out', out, ...locationFlags(f)]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const manifest = JSON.parse(readPackage(r.json.package).members[0].data);
      assert.deepEqual(manifest.capsules.map(c => c.workItemId), []);
      assert.ok(manifest.excluded.some(e => e.reason === 'capsule-running' && e.path.endsWith('wi_paused.git')));
    } finally {
      setStatus(f, { machine_id: 'm1', auto: false, jobs: [], queue: { pending: 0, running: 0 } });
    }
  });

  it('packs only the chosen categories: skipped database rows are deleted from the copy, a running job does not matter', () => {
    const out = join(f.root, 'partial');
    writeFileSync(join(f.root, 'pf-calls.log'), '');
    setStatus(f, { machine_id: 'm1', auto: true, jobs: [{ work_item_id: 'wi_paused', slug: 'workstation#1', status: 'running' }], queue: { pending: 2, running: 1 } });
    try {
      const r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'sessions,work-items', '--harness', 'none', '--scratch', 'none', '--out', out, ...locationFlags(f)]);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.deepEqual(r.json.selection, { sessions: true, files: false, repos: false, workItems: true, memories: false, messages: false, capsules: false });
      const pkg = readPackage(r.json.package);
      const manifest = JSON.parse(pkg.members[0].data);
      assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
      assert.deepEqual(manifest.selection.categories, r.json.selection);
      const kinds = new Set(manifest.entries.map(e => e.kind));
      assert.deepEqual([...kinds].sort(), ['environment', 'records', 'session', 'session-sidecar'], 'the environment snapshot always travels (v2)');
      assert.deepEqual([manifest.files, manifest.repos, manifest.capsules], [{ count: 0, bytes: 0 }, [], []]);
      assert.deepEqual(manifest.records.files, { projects: 'records/projects.jsonl', users: 'records/users.jsonl', workItems: 'records/work-items.jsonl',
        dependencies: 'records/dependencies.jsonl', comments: 'records/comments.jsonl', events: 'records/events.jsonl', schema: 'records/schema.json' });
      assert.deepEqual(manifest.records.counts, { projects: 2, users: 1, workItems: 6, dependencies: 1, comments: 2, events: 3 });
      assert.ok(!pkg.tar.includes('MEMBODY') && !pkg.tar.includes('MSGBODY'), 'skipped rows left no bytes behind');
      assert.ok(pkg.tar.includes('paused goal'), 'work items travel');
      assert.ok(!pfCalls(f).includes('--json ops status'), 'no capsule chosen: the daemon is not consulted');
      const none = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'none', '--harness', 'none', '--scratch', 'none', '--out', join(f.root, 'none'), ...locationFlags(f)]);
      assert.equal(none.status, 0, none.stdout);
      const empty = JSON.parse(readPackage(none.json.package).members[0].data);
      assert.deepEqual([empty.records, empty.entries.map(e => e.path), empty.sessions.length], [null, ['environment/snapshot.json'], 0]);
      const reposOnly = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'repos', '--harness', 'none', '--scratch', 'none', '--out', join(f.root, 'repos-only'), ...locationFlags(f)]);
      assert.equal(reposOnly.status, 0, reposOnly.stdout);
      const kindsOnly = new Set(JSON.parse(readPackage(reposOnly.json.package).members[0].data).entries.map(e => e.kind));
      assert.deepEqual([...kindsOnly].sort(), ['environment', 'repo-bundle', 'repo-diff', 'repo-untracked'], 'repositories without workspace files');
    } finally {
      setStatus(f, { machine_id: 'm1', auto: false, jobs: [], queue: { pending: 0, running: 0 } });
    }
  });

  it('scratch full mode (v2) carries every file of the entry but the rebuildable ones', () => {
    const r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'none', '--harness', 'none', '--scratch', `${S2}:full`, '--out', join(f.root, 'full-s2'), ...locationFlags(f)]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const pkg = readPackage(r.json.package);
    assert.deepEqual(pkg.members.map(m => m.path).filter(p => p.startsWith('scratch/')).sort(), [`scratch/${S2}/data.bin`, `scratch/${S2}/diagram.svg`, `scratch/${S2}/logs/metrics.md`, `scratch/${S2}/report.md`]);
    const manifest = JSON.parse(pkg.members[0].data);
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    assert.deepEqual(manifest.scratch.modes, { [S2]: 'full' });
    assert.ok(r.json.rebuildable.files > 6);
    assert.equal(r.json.excluded.rebuildable, undefined);
  });

  it('build --dry-run (v2) answers the expected size of this choice, raw and compressed, and writes nothing', () => {
    const out = join(f.root, 'dry');
    const r = runExport(f, ['build', '--dry-run', '--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', SELECTED.join(','), '--out', out, ...locationFlags(f)]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.json.dryRun, true);
    assert.ok(r.json.estimate.bytes > 0);
    assert.ok(r.json.estimate.compressedBytes > 0 && r.json.estimate.compressedBytes <= r.json.estimate.bytes);
    assert.ok(r.json.rebuildable.files > 0);
    assert.equal(existsSync(out), false);
  });

  describe('a full build while the AIHub holds an open write', () => {
    let r, pkg, manifest, members, out;
    before(() => {
      out = join(f.root, 'out');
      f.db.exec("BEGIN IMMEDIATE; INSERT INTO memories (id,project_id,owner_user_id,type,visibility,authority_path,content_sha,content_len,status,created_at,updated_at,content) VALUES ('mem_uncommitted','prj_ws','usr_ws','fact.test','project','memory/u','x',1,'active','t','t','u');");
      try {
        r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', SELECTED.join(','), '--out', out, ...locationFlags(f)]);
      } finally { f.db.exec('ROLLBACK'); }
      assert.equal(r.status, 0, r.stdout + r.stderr);
      pkg = readPackage(r.json.package);
      manifest = JSON.parse(pkg.members[0].data);
      members = memberMap(pkg);
    });

    it('writes a .tar.gz with its sha256 beside it, read back and verified', async () => {
      assert.equal(r.json.ok, true);
      assert.equal(r.json.verify, 'ok');
      assert.match(r.json.package, /\/pf-v02-export-\d{8}T\d{6}Z-[0-9a-f]{8}\.tar\.gz$/);
      const bytes = readFileSync(r.json.package);
      assert.equal(sha(bytes), r.json.sha256);
      assert.equal(readFileSync(`${r.json.package}.sha256`, 'utf8'), `${r.json.sha256}  ${r.json.package.split('/').pop()}\n`);
      assert.equal((await verifyPackage(r.json.package)).sha256, r.json.sha256);
      assert.deepEqual(readdirSync(out).sort(), [r.json.package.split('/').pop(), `${r.json.package.split('/').pop()}.sha256`].sort(), 'no staging left');
    });

    it('manifest.json comes first, satisfies manifest.schema.json and lists every other member in order with its sha256', () => {
      assert.equal(pkg.members[0].path, 'manifest.json');
      assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
      assert.equal(manifest.format, 'pf-v02-export/2');
      assert.equal(manifest.exporter.version, '2.0.0');
      assert.equal(manifest.exporter.sha256, OWN_SHA);
      const rest = pkg.members.slice(1);
      assert.deepEqual(rest.map(m => m.path), manifest.entries.map(e => e.path));
      for (const [i, m] of rest.entries()) {
        assert.equal(m.size, manifest.entries[i].size);
        assert.equal(sha(m.data), manifest.entries[i].sha256, m.path);
      }
      assert.deepEqual(manifest.totals, { entries: rest.length, bytes: rest.reduce((n, m) => n + m.size, 0) });
      assert.ok(pkg.members.every(m => m.magic === 'ustar\0' && (m.mode === 0o644 || m.mode === 0o755)));
      assert.equal(pkg.endBlocks, 2);
    });

    it('GNU tar reads the same member list (pax paths included)', () => {
      // literal quoting: GNU tar prints the names' bytes as they are whatever the locale (in POSIX it escapes non-ASCII as \NNN)
      const t = spawnSync('tar', ['--quoting-style=literal', '-tzf', r.json.package], { encoding: 'utf8' });
      assert.equal(t.status, 0, t.stderr);
      assert.deepEqual(t.stdout.split('\n').filter(Boolean), pkg.members.map(m => m.path));
    });

    it('no credential file, no sentinel and no step transcript anywhere in the package or the output', () => {
      assertNoSecrets(pkg.tar.toString('latin1'), 'the package');
      assertNoSecrets(Buffer.from(pkg.tar.toString('utf8')).toString('utf8'), 'the package (utf8)');
      assertNoSecrets(r.stdout + r.stderr, 'build output');
      assert.ok(!pkg.tar.includes(STEP_MARKER), 'a step transcript leaked');
      for (const path of members.keys()) assert.equal(isCredentialPath(path.replace(/^(files|scratch)\//, '')), false, path);
      const reasons = manifest.excluded.filter(e => e.reason === 'credential').map(e => e.path);
      for (const tail of ['.pi/agent/auth.json', '.claude/settings.json', '.claude.json', 'cli.toml', 'cli-public.toml', '.ssh',
        '.config/gh', '.git-credentials', 'step-agent/auth.json', 'claude-config/settings.json', 'bootstrap-admin.key',
        'workspace/.env', 'app/.env.local', 'certs/server.pem', 'certs/server.key', 'deploy/id_rsa', '.repo/proj/.env', 'token.key']) {
        assert.ok(reasons.some(p => p.endsWith(tail)), `credential ${tail} listed in excluded`);
      }
      assert.equal(manifest.excluded.filter(e => e.reason === 'step-transcripts').reduce((n, e) => n + e.count, 0), 2);
    });

    it('AIHub data travels as contract JSON records (v0.2.4 column names), never as a database file; committed rows only', () => {
      assert.ok(![...members.keys()].some(p => p.startsWith('db/') || p.endsWith('.db')));
      assert.equal(manifest.records.format, 'pf-v02-records/1');
      assert.deepEqual(manifest.records.files, { projects: 'records/projects.jsonl', users: 'records/users.jsonl', workItems: 'records/work-items.jsonl',
        dependencies: 'records/dependencies.jsonl', comments: 'records/comments.jsonl', events: 'records/events.jsonl', memories: 'records/memories.jsonl',
        conversations: 'records/conversations.jsonl', messages: 'records/messages.jsonl', schema: 'records/schema.json' });
      assert.deepEqual(manifest.records.counts, { projects: 2, users: 1, workItems: 6, dependencies: 1, comments: 2, events: 3, memories: 2,
        conversations: 1, messages: 1 });
      assert.ok(manifest.entries.filter(e => e.path.startsWith('records/')).every(e => e.kind === 'records'));
      const t = '2026-11-01T00:00:00Z';
      const read = name => jsonl(members.get(manifest.records.files[name]));
      assert.deepEqual(read('projects'), [{ id: 'prj_other', name: 'other', status: 'active', repos: [] }, { id: 'prj_ws', name: 'workstation', status: 'active', repos: [] }]);
      assert.deepEqual(read('users'), [{ id: 'usr_ws', display_name: 'Workstation', kind: 'human' }]);
      const wis = read('workItems');
      assert.deepEqual(wis.map(w => [`${w.project}#${w.seq}`, w.status, w.bundle_name, w.step]), [['other#1', 'paused', 'develop', null],
        ['workstation#1', 'paused', 'develop', 'build'], ['workstation#2', 'running', 'develop', null], ['workstation#3', 'queued', null, null],
        ['workstation#4', 'blocked', 'develop', null], ['workstation#5', 'wrapped', 'develop', null]]);
      assert.deepEqual(wis.find(w => w.id === 'wi_paused'), { id: 'wi_paused', project: 'workstation', seq: 1, goal: 'paused goal', content: 'body',
        parent_id: 'wi_done', status: 'paused', priority: 'high', milestone: 'm1', labels: ['migr'], attrs: { x: { y: 1 } }, reporter: 'usr_ws',
        assignee: null, waiting_on: null, bundle_name: 'develop', repo_inventory: [{ name: 'proj' }], step: 'build', created_at: t, updated_at: t,
        closed_at: null });
      assert.deepEqual(read('comments'), [
        { seq: 1, id: 'cmt_1', work_item_id: 'wi_paused', author: 'usr_ws', body: 'a comment', reply_to: null, created_at: t },
        { seq: 2, id: 'cmt_2', work_item_id: 'wi_paused', author: 'usr_ws', body: 'a reply', reply_to: 'cmt_1', created_at: t }]);
      assert.deepEqual(read('events').map(e => [e.work_item_id, e.event_type, e.payload]), [['wi_paused', 'step_started', { step: 'analyze' }],
        ['wi_paused', 'step_started', { step: 'build' }], ['wi_paused', 'paused', 'not json']]);
      assert.deepEqual(read('dependencies'), [{ blocking_wi_id: 'wi_paused', blocked_wi_id: 'wi_queued', kind: 'blocks', created_at: t }]);
      const memories = read('memories');
      assert.deepEqual(memories.map(m => m.id), ['mem_1', 'mem_2'], 'active and committed only');
      assert.deepEqual(memories[0], { id: 'mem_1', project: 'workstation', owner_user_id: 'usr_ws', work_item_id: 'wi_paused', type: 'fact.test',
        title: 'one', visibility: 'project', tags: ['t1'], related: ['mem_2'], content: 'MEMBODY-one', content_sha: sha('MEMBODY-one'),
        writer_kind: null, writer_details: null, created_at: t, updated_at: t });
      assert.deepEqual(read('conversations'), [{ id: 'cnv_1', kind: 'direct', name: null, created_at: t, members: [] }]);
      assert.deepEqual(read('messages'), [{ seq: 1, id: 'msg_1', conversation_id: 'cnv_1', sender_id: 'usr_ws', text: 'MSGBODY-team', about_wi: null,
        reply_to: null, created_at: t }]);
      assert.ok(!pkg.tar.includes(sha('not-a-real-key')) && !pkg.tar.includes('workstation@polyforge.local'), 'no key hash, no email');
      assert.ok(!pkg.tar.includes('mem_uncommitted'));
    });

    it('records/schema.json describes every record file field by field and carries the source database\'s schema', () => {
      assert.equal(manifest.records.files.schema, 'records/schema.json');
      assert.equal(manifest.entries.find(e => e.path === 'records/schema.json').kind, 'records');
      const doc = JSON.parse(members.get('records/schema.json').data);
      assert.equal(doc.format, 'pf-v02-records/1');
      const jsonlNames = Object.keys(manifest.records.files).filter(name => name !== 'schema');
      assert.deepEqual(Object.keys(doc.files).sort(), jsonlNames.sort());
      for (const name of jsonlNames) {
        const fields = doc.files[name].fields;
        assert.ok(fields.every(x => typeof x.name === 'string' && typeof x.type === 'string' && typeof x.nullable === 'boolean' && x.meaning.length >= 2), name);
        for (const row of jsonl(members.get(manifest.records.files[name]))) {
          assert.deepEqual(Object.keys(row), fields.map(x => x.name), `${name}: record keys follow schema.json`);
          for (const x of fields) if (!x.nullable) assert.notEqual(row[x.name], null, `${name}.${x.name} is never null`);
        }
      }
      assert.equal(doc.source.environment, 'v0.2-workstation');
      assert.deepEqual(doc.source.schemaVersions, { probed: { 'v0.2.1': true, 'v0.2.3': true, 'v0.2.4': true, 'v0.3.0': false }, recorded: null });
      assert.deepEqual(Object.keys(doc.source.tables).sort(), ['conversation_members', 'conversations', 'memories', 'messages', 'projects', 'users',
        'wi_comments', 'wi_dependencies', 'wi_events', 'work_items']);
      assert.ok(Object.values(doc.source.tables).every(sql => /^CREATE TABLE/.test(sql)));
      assert.match(doc.source.tables.work_items, /bundle_name\s+TEXT/);
    });

    it('capsule chains: only unfinished, non-running work items with a non-empty bare repo, as complete git bundles', () => {
      assert.deepEqual(manifest.capsules.map(c => [c.workItemId, c.slug, c.status, c.lane, c.path]), [
        ['wi_paused', 'workstation#1', 'paused', 'develop', 'capsules/wi_paused.bundle']]);
      assert.deepEqual(manifest.capsules[0].refs.map(x => x.name).sort(), ['refs/heads/main', 'refs/pf-task/wi_paused/1', 'refs/pf-wip/wi_paused']);
      const reasons = Object.fromEntries(manifest.excluded.filter(e => e.reason.startsWith('capsule-')).map(e => [e.path.split('/').pop(), e.reason]));
      assert.deepEqual(reasons, { 'wi_running.git': 'capsule-running', 'wi_queued.git': 'capsule-missing', 'wi_blocked.git': 'capsule-empty' });
      const file = bundleFile(f.root, members.get('capsules/wi_paused.bundle'));
      const verify = spawnSync('git', ['bundle', 'list-heads', file], { encoding: 'utf8', env: gitEnv() });
      assert.equal(verify.status, 0, verify.stderr);
      assert.ok(!members.has('capsules/wi_other.bundle'), 'another project\'s work item gets no capsule');
    });

    it('sessions: Pi and Claude originals, complete lines only, sidecars and the Pi Web record; step transcripts out', () => {
      assert.deepEqual(manifest.sessions.map(s => [s.kind, s.id, s.cwd, s.truncated]).sort(), [
        ['claude', CLAUDE_ID, '/workspace', false], ['pi', PI_ID, '/workspace', true], ['pi', PI_ID2, '/workspace/notes', false]].sort());
      const live = manifest.sessions.find(s => s.id === PI_ID);
      const data = members.get(live.path).data.toString('utf8');
      assert.ok(data.endsWith('\n') && !data.includes('"id":"e2"') && data.includes('"id":"e1"'), 'the half-written last line is cut');
      assert.equal(live.bytes, members.get(live.path).size);
      const claude = manifest.sessions.find(s => s.kind === 'claude');
      assert.equal(claude.path, `sessions/claude/projects/-workspace/${CLAUDE_ID}.jsonl`);
      assert.deepEqual(claude.sidecars.sort(), [`sessions/claude/projects/-workspace/${CLAUDE_ID}/subagents/agent-a1.jsonl`,
        `sessions/claude/projects/-workspace/${CLAUDE_ID}/subagents/agent-a1.meta.json`]);
      assert.equal(claude.piWeb.name, 'Claude chat');
      assert.ok(manifest.sessions.every(x => x.station === null), 'v0.2 sessions carry no station metadata');
      assert.equal(claude.created, '2026-11-03T09:00:00.000Z');
      assert.ok(manifest.excluded.some(e => e.reason === 'not-a-session' && e.path.endsWith('readme.txt')));
      assert.ok(manifest.excluded.some(e => e.reason === 'not-a-session' && e.path.endsWith('-workspace/memory') && e.count === 1));
    });

    it('workspace files: everything but capsules/, scratch/, .repo/ and .git internals; symlinks listed, exec bit kept', () => {
      const files = [...members.keys()].filter(p => p.startsWith('files/')).sort();
      assert.deepEqual(files, [`files/${LONG_REL}`, 'files/.polyforge/workflows/mylane/workflow.yaml', 'files/AGENTS.md', 'files/bin/run.sh',
        'files/empty.txt', 'files/notes/plan.md', 'files/tools/sub/tool.py', 'files/中文名.md'].sort());
      assert.equal(members.get('files/bin/run.sh').mode, 0o755);
      assert.equal(members.get('files/AGENTS.md').mode, 0o644);
      assert.equal(members.get('files/中文名.md').data.toString('utf8'), '中文内容\n');
      assert.ok(manifest.excluded.some(e => e.reason === 'symlink' && e.path.endsWith('link-to-agents')));
      assert.deepEqual(manifest.files, { count: files.length, bytes: files.reduce((n, p) => n + members.get(p).size, 0) });
    });

    it('repositories (v2): only unpushed commits travel, with their prerequisites; a pushed repo is its remote and commits', () => {
      const byPath = Object.fromEntries(manifest.repos.map(x => [x.path, x]));
      const projDir = join(f.ws, '.repo', 'proj');
      const commit = (ref, dir = projDir) => gitIn(dir, 'rev-parse', ref).trim();
      const proj = byPath['.repo/proj'];
      assert.equal(proj.reason, 'unpushed');
      assert.equal(proj.head, 'feature');
      assert.equal(proj.commit, commit('HEAD'));
      assert.deepEqual(proj.remotes, [{ name: 'origin', url: 'https://example.test/proj.git' }]);
      assert.deepEqual(proj.branches, [{ name: 'feature', upstream: null, unpushed: 1, commit: commit('feature') },
        { name: 'main', upstream: 'origin/main', unpushed: 0, commit: commit('main') }, { name: 'wi-1', upstream: null, unpushed: 1, commit: commit('wi-1') }]);
      assert.deepEqual(proj.worktrees, [{ path: 'capsules/workstation-1/repos/proj', branch: 'wi-1', commit: commit('wi-1') }]);
      assert.equal(proj.bundleScope, 'unpushed');
      assert.deepEqual(proj.prerequisites, [commit('main')]);
      assert.deepEqual(proj.refs.map(r => r.name), ['refs/heads/feature', 'refs/heads/wi-1']);
      assert.equal(proj.into, null);
      assert.equal(proj.dirty, true);
      assert.deepEqual(proj.untracked, ['repos/.repo/proj/untracked/notes.txt']);
      assert.match(members.get(proj.diff).data.toString('utf8'), /\+local edit/);
      // the bundle alone is no clone; the remote plus the bundle bring the unpushed commits back
      const bundle = bundleFile(f.root, members.get(proj.bundle));
      assert.notEqual(spawnSync('git', ['clone', '-q', bundle, join(f.root, 'bundle-alone')], { env: gitEnv() }).status, 0);
      const clone = join(f.root, 'clone-proj');
      gitIn(f.root, 'clone', '-q', join(f.root, 'remotes', 'proj.git'), clone);
      gitIn(clone, 'fetch', '-q', bundle, 'refs/heads/*:refs/remotes/b/*');
      assert.equal(gitIn(clone, 'log', '-1', '--format=%s', 'b/feature').trim(), 'unpushed feature');
      assert.equal(gitIn(clone, 'log', '-1', '--format=%s', 'b/wi-1').trim(), 'capsule work');
      const clean = byPath['.repo/clean'];
      assert.deepEqual([clean.reason, clean.bundle, clean.bundleScope, clean.commit], ['all-pushed-clean', null, null, commit('HEAD', join(f.ws, '.repo', 'clean'))]);
      const sub = byPath['tools/sub'];
      assert.deepEqual([sub.reason, sub.location, sub.bundleScope, sub.prerequisites], ['no-remote', 'nested', 'all', []]);
      gitIn(f.root, 'clone', '-q', bundleFile(f.root, members.get(sub.bundle)), join(f.root, 'clone-sub'));
      // a capsule's worktree: its branch travels in its repository's bundle; nothing of its own
      const worktree = byPath['capsules/workstation-1/repos/proj'];
      assert.deepEqual([worktree.location, worktree.reason, worktree.into, worktree.head, worktree.bundle, worktree.diff, worktree.untracked],
        ['capsule', 'worktree', '.repo/proj', 'wi-1', null, null, []]);
      // a clone in scratch: only its unpushed commits, for .repo/proj (same remote); no diff, no untracked files
      const copy = byPath[`scratch/${S2}/proj-copy`];
      assert.deepEqual([copy.location, copy.reason, copy.into, copy.bundleScope, copy.diff, copy.untracked], ['scratch', 'unpushed', '.repo/proj', 'unpushed', null, []]);
      assert.deepEqual(copy.refs.map(r => r.name), ['refs/heads/experiment']);
      assert.ok(![...members.keys()].some(p => p.includes('/.git/') || p.startsWith('files/.repo/')));
    });

    it('scratch (v2): the chosen entries in their mode; rebuildable content never travels and is counted by reason', () => {
      const scratch = [...members.keys()].filter(p => p.startsWith('scratch/')).sort();
      assert.deepEqual(scratch, ['scratch/loose.txt', 'scratch/raw/20261201T000000Z-batch-a1/data.json', `scratch/${S2}/diagram.svg`, `scratch/${S2}/logs/metrics.md`, `scratch/${S2}/report.md`]);
      assert.deepEqual(manifest.scratch.selected, ['raw/20261201T000000Z-batch-a1', 'loose.txt', S2]);
      assert.deepEqual(manifest.scratch.modes, { 'raw/20261201T000000Z-batch-a1': 'docs', 'loose.txt': 'full', [S2]: 'docs' });
      assert.deepEqual(manifest.scratch.docsSkipped, { files: 1, bytes: 'binary\n'.length });
      assert.deepEqual(manifest.scratch.offered, ['loose.txt', 'raw/20261201T000000Z-batch-a1', 'sessions/20261202T000000Z-s1', S2, 'tasks/task-t1']);
      assert.deepEqual(Object.keys(manifest.rebuildable.reasons).sort(), ['archive', 'build-output', 'dependencies', 'log', 'rebuild-dir', 'repository']);
      assert.deepEqual(manifest.rebuildable.reasons.log, { files: 2, bytes: 'log\n'.length + 'log dir\n'.length });
      assert.equal(manifest.rebuildable.files, Object.values(manifest.rebuildable.reasons).reduce((n, r) => n + r.files, 0));
    });

    it('environment (v2): a snapshot of what the machine has installed, from read-only tools; credentials by name and purpose only', () => {
      const member = members.get('environment/snapshot.json');
      assert.equal(manifest.environment, 'environment/snapshot.json');
      assert.equal(manifest.entries.find(e => e.path === 'environment/snapshot.json').kind, 'environment');
      const snap = JSON.parse(member.data);
      assert.equal(snap.format, 'pf-environment-snapshot/1');
      // the shape the host's rebuild page reads (service/env-declaration.ts parseSnapshot): it drops nothing of it
      assert.deepEqual(snap.tools, { node: ['24.22.2'], go: ['1.26.11', '1.27.4'], python: ['3.12.3'], rust: ['1.98.0'], java: ['21.0.5'] });
      assert.deepEqual(snap.systemPackages, { jq: '1.7.1-3', zstd: '1.5.6+dfsg-1' });
      assert.deepEqual(snap.images, [{ ref: 'caddy:2.10.2-alpine', id: FAKE_IMAGE, repoDigests: [`caddy@sha256:${'b'.repeat(64)}`] }]);
      assert.deepEqual(snap.harnesses, { pi: '0.70.0', claude: '2.1.0' });
      assert.deepEqual(snap.unavailable, []);
      assert.deepEqual(parseSnapshot(snap), { takenAt: snap.takenAt, tools: snap.tools, systemPackages: snap.systemPackages, images: snap.images, harnesses: snap.harnesses });
      assert.ok(!member.data.includes('SECRET'), 'of an image only its id, tags and digests');
      assert.deepEqual(manifest.credentials.filter(c => c.source === 'declared'), [{ name: 'github-ssh', purpose: 'push to the git host', source: 'declared' }]);
      for (const name of ['pi-provider', 'claude', 'aihub', 'ssh', 'gh']) assert.ok(manifest.credentials.some(c => c.name === name && c.source === 'found'), name);
      assertNoSecrets(JSON.stringify(manifest.credentials), 'credentials list');
    });

    it('the read-back check catches a changed member', async () => {
      const tar = Buffer.from(pkg.tar);
      const at = tar.indexOf(Buffer.from('# workspace notes'));
      tar[at] = 0x21;
      const bad = join(f.root, 'tampered.tar.gz');
      writeFileSync(bad, gzipSync(tar));
      await assert.rejects(verifyPackage(bad), /sha256 mismatch for files\/AGENTS\.md/);
    });
  });
});

describe('external mode (team AIHub)', () => {
  let f, r, pkg, manifest;
  before(() => {
    f = makeWorkstation(tempRoot('external'), 'external');
    // As in Pi Web: the export session's cwd is HOME (/root), the one place its file browser always shows.
    r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'sessions,files,repos', '--harness', 'none', '--scratch', 'none', ...locationFlags(f)], { cwd: f.home });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    pkg = readPackage(r.json.package);
    manifest = JSON.parse(pkg.members[0].data);
  });

  it('without the snapshot tools (v2) the snapshot is empty and names the tools that did not answer, and the build still succeeds', () => {
    const bare = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'none', '--harness', 'none', '--scratch', 'none', '--out', join(f.root, 'no-tools'), ...locationFlags(f)],
      { env: { PATH: GIT_ONLY } });
    assert.equal(bare.status, 0, bare.stdout + bare.stderr);
    const members = readPackage(bare.json.package).members;
    const snap = JSON.parse(members.find(m => m.path === 'environment/snapshot.json').data);
    assert.deepEqual([snap.tools, snap.systemPackages, snap.images, snap.harnesses], [{}, {}, [], {}]);
    assert.deepEqual(snap.unavailable, ['claude', 'docker', 'dpkg-query', 'go', 'java', 'mise', 'node', 'pi', 'python3', 'rustc']);
    assert.deepEqual(parseSnapshot(snap), { takenAt: snap.takenAt, tools: {}, systemPackages: {}, images: [], harnesses: {} });
  });

  it('carries no AIHub record and no capsule, even with an AIHub database on disk', () => {
    assert.equal(existsSync(join(f.aihub, 'aihub.db')), true);
    assert.equal(manifest.records, null);
    assert.deepEqual(manifest.capsules, []);
    assert.ok(!pkg.members.some(m => m.path.startsWith('records/') || m.path.startsWith('capsules/')));
    assert.deepEqual(manifest.source, { environment: 'v0.2-workstation', mode: 'external', project: 'team', server: 'https://hub.example.test:8443',
      serverHost: 'hub.example.test', pfVersion: 'v0.2.4', versions: { image: 'v0.2.4', imageBaseLevel: null, imageStage0: null, imagePlatform: null, components: 'v0.2.4', bundle: null }, workspace: f.ws, home: f.home });
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
  });

  it('lists the unfinished work items this machine worked on (metadata only, read-only pf) for the resume candidates', () => {
    const expected = { hubQueried: true, items: [
      { workItemId: 'wi_ext1', slug: 'team#7', project: 'team', status: 'paused', lane: 'develop', step: 'build', paused: true, heldHere: true },
      { workItemId: 'wi_ext2', slug: 'team#9', project: 'team', status: 'parked', lane: 'review', step: 'verify', paused: false, heldHere: false },
    ] };
    assert.deepEqual(manifest.externalWorkItems, expected);
    assert.ok(!pkg.tar.includes('secret goal') && !r.stdout.includes('secret goal'), 'no work item content travels');
    const probe = runExport(f, ['probe', ...locationFlags(f)]);
    assert.deepEqual(probe.json.externalWorkItems, expected);
    assert.ok(pfCalls(f).every(call => /^--json (version|ops status|queue --status (running|paused|parked|blocked) --limit 200|watch wi_ext[12] --once)$/.test(call)), 'read-only pf only');
  });

  it('offers no database category: choosing one is refused, the selection records them as not offered', () => {
    const r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'sessions,memories', '--harness', 'none', '--scratch', 'none', '--out', join(f.root, 'x'), ...locationFlags(f)]);
    assert.equal(r.status, 3);
    assert.equal(r.json.error.code, 'category-unavailable');
    assert.deepEqual(manifest.selection.categories, { sessions: true, files: true, repos: true, workItems: null, memories: null, messages: null, capsules: null });
    const probe = runExport(f, ['probe', ...locationFlags(f)]);
    assert.deepEqual(probe.json.categories.filter(c => !c.available).map(c => c.name), ['work-items', 'memories', 'messages', 'capsules']);
  });

  it('still carries sessions, files and repositories; --scratch none carries no scratch', () => {
    assert.equal(manifest.sessions.length, 3);
    assert.ok(pkg.members.some(m => m.path === 'files/AGENTS.md'));
    assert.ok(pkg.members.some(m => m.path === 'repos/.repo/proj/repo.bundle'));
    assert.deepEqual(manifest.scratch.selected, []);
    assert.ok(!pkg.members.some(m => m.path.startsWith('scratch/')));
  });

  it('lands by default under the export session\'s cwd (pf-v02-export/), where Pi Web\'s file browser shows it; no secret leaks', () => {
    assert.match(r.json.package, new RegExp(`^${f.home}/pf-v02-export/\\d{8}T\\d{6}Z-[0-9a-f]{8}/pf-v02-export-\\d{8}T\\d{6}Z-[0-9a-f]{8}\\.tar\\.gz$`));
    assert.ok(existsSync(`${r.json.package}.sha256`));
    assertNoSecrets(gunzipSync(readFileSync(r.json.package)).toString('latin1'), 'the external package');
    assertNoSecrets(r.stdout + r.stderr, 'build output');
    const again = runExport(f, ['probe', ...locationFlags(f)]);
    assert.equal(again.status, 0);
    assert.equal(again.json.workItems, null);
    assert.equal(again.json.memories, null);
  });

  it('a session working in the workspace exports under it, and the next export never packs an earlier package', () => {
    const first = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--harness', 'none', '--scratch', 'none', ...locationFlags(f)], { cwd: f.ws });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.match(first.json.package, new RegExp(`^${f.ws}/pf-v02-export/`));
    const second = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--harness', 'none', '--scratch', 'none', ...locationFlags(f)], { cwd: f.ws });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    const next = readPackage(second.json.package);
    assert.ok(!next.members.some(m => m.path.startsWith('files/pf-v02-export/')), 'an export directory is never workspace data');
    const listed = JSON.parse(next.members[0].data).excluded;
    assert.ok(listed.some(e => e.reason === 'export-output' && e.path === join(f.ws, 'pf-v02-export')));
  });

  it('a project\'s list at pf\'s 200-row cap may be incomplete: hubQueried is false and stderr says why; under the cap it is true', () => {
    const capped = makeWorkstation(tempRoot('capped'), 'external');
    const rows = (project, n, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `wi_${project}_${from + i}`, slug: `${project}#${from + i + 100}`,
      project, status: 'paused', bundle_name: 'develop', session_machine: 'm-other', goal: 'secret goal' }));
    const held = { id: 'wi_ext1', slug: 'team#7', project: 'team', status: 'paused', bundle_name: 'develop', session_machine: 'm-ext', goal: 'secret goal one' };
    // the merged list caps each project apart: 150 rows of each of two projects are whole lists
    answer(capped, ['queue', '--status', 'paused', '--limit', '200'], { items: [held, ...rows('team', 149), ...rows('other', 150)], total: 300 });
    const whole = runExport(capped, ['probe', ...locationFlags(capped)]);
    assert.equal(whole.status, 0, whole.stdout + whole.stderr);
    assert.equal(whole.json.externalWorkItems.hubQueried, true);
    assert.doesNotMatch(whole.stderr, /200/);
    answer(capped, ['queue', '--status', 'paused', '--limit', '200'], { items: [held, ...rows('team', 199)], total: 200 });
    const cut = runExport(capped, ['probe', ...locationFlags(capped)]);
    assert.equal(cut.status, 0, cut.stdout + cut.stderr);
    assert.equal(cut.json.externalWorkItems.hubQueried, false);
    assert.deepEqual(cut.json.externalWorkItems.items.map(item => item.workItemId), ['wi_ext1', 'wi_ext2'], 'the rows read still count');
    assert.match(cut.stderr, /\[export-v02\] pf queue --status paused answered 200 work items of one project, pf's cap: /);
    assert.doesNotMatch(cut.stderr, /secret goal|team#/);
  });
});

describe('v0.3 host (station sessions, built-in AIHub)', () => {
  let f, probe, r, pkg, manifest, members;
  before(() => {
    f = makeV03Host(tempRoot('v03'));
    const env = { PF_STATION_STATE: f.state };
    probe = runExport(f, ['probe', ...hostFlags(f)], { env, cwd: f.ws });
    r = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'tasks/t9', '--out', join(f.root, 'out'), ...hostFlags(f)], { env, cwd: f.ws });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    pkg = readPackage(r.json.package);
    manifest = JSON.parse(pkg.members[0].data);
    members = memberMap(pkg);
  });

  it('probe recognises the host: station state from PF_STATION_STATE, the workspace from the cwd, the built-in AIHub', () => {
    assert.equal(probe.status, 0, probe.stdout + probe.stderr);
    assert.deepEqual(probe.json.source, { environment: 'v0.3-host', mode: 'local', project: 'polyforge', server: null, serverHost: null,
      pfVersion: 'v0.3.0-dev.28', versions: { image: '0.3.0-dev.27', imageBaseLevel: 3, imageStage0: 2, imagePlatform: 'linux/amd64',
        components: null, bundle: '0.3.0-dev.28' }, workspace: f.ws, home: f.home });
    assert.deepEqual(probe.json.categories.map(c => [c.name, c.available, c.count]), [['sessions', true, 2], ['files', true, 2], ['repos', true, 0],
      ['work-items', true, 2], ['memories', true, 1], ['messages', true, 1], ['capsules', true, 1]]);
    assert.deepEqual(probe.json.scratch.map(x => x.id), ['raw/20261201T000000Z-batch-a1', 'tasks/t9']);
  });

  it('names the host\'s Pi variables among the credentials to set again (polyforge#326), never their values', () => {
    assert.ok(probe.json.credentials.some(c => c.name === 'pi-env' && c.purpose === 'Pi 的环境变量（可能含 key）' && c.source === 'found'),
      JSON.stringify(probe.json.credentials));
    assertNoSecrets(probe.stdout + probe.stderr, 'the v0.3 probe');
  });

  it('packs this workspace\'s plain sessions from the station store, with their station metadata', () => {
    assert.deepEqual(schemaErrors(SCHEMA, manifest), []);
    assert.equal(manifest.source.environment, 'v0.3-host');
    const byKind = Object.fromEntries(manifest.sessions.map(x => [x.kind, x]));
    assert.equal(manifest.sessions.length, 2);
    assert.equal(byKind.pi.id, V03.native);
    assert.equal(byKind.pi.path, `sessions/pi/${V03.pi}/2026-12-01T00-00-00-000Z_${V03.native}.jsonl`);
    assert.equal(byKind.pi.cwd, f.ws);
    assert.deepEqual([byKind.pi.station.id, byKind.pi.station.title, byKind.pi.piWeb], [V03.pi, 'Pi 会话', null]);
    assert.equal(byKind.claude.id, V03.claude);
    assert.equal(byKind.claude.path, `sessions/claude/projects/-ws-notes/${V03.claude}.jsonl`);
    assert.deepEqual(byKind.claude.sidecars, [`sessions/claude/projects/-ws-notes/${V03.claude}/subagents/agent-x.jsonl`]);
    assert.deepEqual([byKind.claude.station.title, byKind.claude.station.archived], ['Claude 会话', true]);
    assert.ok(manifest.excluded.some(e => e.reason === 'session-kind' && e.path.endsWith(V03.author)));
    assert.ok(![...members.keys()].some(p => p.includes(V03.other) || p.includes('-elsewhere') || p.endsWith('history.jsonl')));
  });

  it('carries the built-in AIHub as records and the capsule chain; nothing from the state dir but sessions', () => {
    assert.deepEqual(manifest.records.counts, { projects: 1, users: 1, workItems: 2, dependencies: 0, comments: 0, events: 0, notes: 2, memories: 1,
      conversations: 1, messages: 1 });
    // run notes with the work items, oldest first, every column; the person who concluded one is among the users
    assert.equal(manifest.records.files.notes, 'records/notes.jsonl');
    assert.deepEqual(jsonl(members.get('records/notes.jsonl')), [
      { id: 'win_v3a', work_item_id: 'wi_v3done', kind: 'decision', title: 'chose the safe default', body: '', evidence: '', step: 'plan', round: 1, spawn: 1,
        machine_id: 'm-host', noted_at: '2026-12-01T00:01:00Z', created_at: '2026-12-01T00:00:00Z', state: 'agreed', mark_reason: null, marked_at: null,
        resolution_reason: 'fine', resolved_by: 'usr_admin', resolved_at: '2026-12-01T00:04:00Z', resolved_basis: 'reporter', followup_wi_id: null,
        defer_milestone: null, defer_wi_id: null },
      { id: 'win_v3b', work_item_id: 'wi_v3open', kind: 'question', title: 'keep the old name?', body: 'both work', evidence: 'go test 0', step: 'build',
        round: 2, spawn: 3, machine_id: 'm-host', noted_at: '2026-12-01T00:02:00Z', created_at: '2026-12-01T00:00:00Z', state: 'pending',
        mark_reason: 'needs a person', marked_at: '2026-12-01T00:03:00Z', resolution_reason: null, resolved_by: null, resolved_at: null,
        resolved_basis: null, followup_wi_id: null, defer_milestone: null, defer_wi_id: null }]);
    assert.deepEqual(jsonl(members.get('records/conversations.jsonl')), [{ id: 'cnv_g', kind: 'group', name: 'team room', created_at: '2026-12-01T00:00:00Z',
      members: ['usr_admin'] }]);
    assert.deepEqual(manifest.capsules.map(c => [c.workItemId, c.slug, c.lane]), [['wi_v3open', 'polyforge#1', 'develop']]);
    const schema = JSON.parse(members.get('records/schema.json').data);
    assert.deepEqual(schema.source.schemaVersions, { probed: { 'v0.2.1': true, 'v0.2.3': true, 'v0.2.4': true, 'v0.3.0': true }, recorded: ['v0.3.0'] });
    assert.match(schema.source.tables.conversations, /created_by/);
    assert.match(schema.source.tables.wi_notes, /^CREATE TABLE wi_notes/);
    assert.deepEqual(schema.files.notes.fields.map(x => x.name), Object.keys(jsonl(members.get('records/notes.jsonl'))[0]));
    assert.deepEqual([...members.keys()].filter(p => p.startsWith('files/')).sort(), ['files/AGENTS.md', 'files/notes/n.md']);
    assertNoSecrets(pkg.tar.toString('latin1'), 'the v0.3 package');
    assertNoSecrets(r.stdout + r.stderr + probe.stdout + probe.stderr, 'the v0.3 output');
    assert.ok(readFileSync(`${r.json.package}.sha256`, 'utf8').startsWith(r.json.sha256));
  });

  it('on the host the default output stays in the workspace\'s scratch/raw as its own export batch', () => {
    const d = runExport(f, ['build', '--expect-sha', OWN_SHA, '--categories', 'files', '--harness', 'none', '--scratch', 'none', ...hostFlags(f)], { env: { PF_STATION_STATE: f.state }, cwd: f.ws });
    assert.equal(d.status, 0, d.stdout + d.stderr);
    assert.match(d.json.package, new RegExp(`^${f.ws}/scratch/raw/\\d{8}T\\d{6}Z-v02-export-[0-9a-f]{8}/pf-v02-export-`));
  });

  it('a store whose run notes take no person\'s conclusion exports those fields empty', () => {
    const g = makeV03Host(tempRoot('v03-notes'));
    const db = new DatabaseSync(join(g.aihub, 'aihub.db'));
    db.exec(`CREATE TABLE wi_notes_new (id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '', evidence TEXT NOT NULL DEFAULT '', step TEXT NOT NULL DEFAULT '', round INTEGER NOT NULL DEFAULT 0,
        spawn INTEGER NOT NULL DEFAULT 0, machine_id TEXT NOT NULL, dedup TEXT NOT NULL, noted_at TEXT NOT NULL, created_at TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', mark_reason TEXT, marked_at TEXT);
      INSERT INTO wi_notes_new SELECT id, work_item_id, kind, title, body, evidence, step, round, spawn, machine_id, dedup, noted_at, created_at,
        'handled', mark_reason, marked_at FROM wi_notes;
      DROP TABLE wi_notes; ALTER TABLE wi_notes_new RENAME TO wi_notes;`);
    db.close();
    const env = { PF_STATION_STATE: g.state };
    const d = runExport(g, ['build', '--expect-sha', OWN_SHA, '--categories', ALL_LOCAL, '--harness', 'none', '--scratch', 'none', '--out', join(g.root, 'out'), ...hostFlags(g)], { env, cwd: g.ws });
    assert.equal(d.status, 0, d.stdout + d.stderr);
    const notes = jsonl(memberMap(readPackage(d.json.package)).get('records/notes.jsonl'));
    assert.deepEqual(notes.map(n => [n.id, n.state, n.resolution_reason, n.resolved_by, n.followup_wi_id, n.defer_milestone]),
      [['win_v3a', 'handled', null, null, null, null], ['win_v3b', 'handled', null, null, null, null]]);
  });

  it('refuses an unknown platform: neither a first-boot record nor station state', () => {
    const bare = runExport(f, ['probe', ...hostFlags(f), '--data-dir', join(f.root, 'nothing')], { cwd: f.ws });
    assert.equal(bare.status, 3);
    assert.equal(bare.json.error.code, 'not-workstation');
  });
});

