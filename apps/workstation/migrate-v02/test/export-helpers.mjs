// Test helpers for export-v02.mjs: a fake v0.2.4 workstation (fake HOME, data dir, local AIHub, workspace), a fake v0.3
// host (station state with its session store and built-in AIHub), a fake pf, an independent tar reader and a small
// JSON-Schema checker. The v0.2 sample database is the v0.2.4 DDL verbatim (export-fixtures/v024-ddl.sql), the v0.3 one
// the current G DDL verbatim (export-fixtures/v030-ddl.sql).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const SCRIPT = join(here, '..', 'export-v02.mjs');
export const SCHEMA = JSON.parse(readFileSync(join(here, '..', 'manifest.schema.json'), 'utf8'));
const DDL = readFileSync(join(here, 'export-fixtures', 'v024-ddl.sql'), 'utf8');
const DDL_V030 = readFileSync(join(here, 'export-fixtures', 'v030-ddl.sql'), 'utf8');
// the run notes table as AIHub's own upgrade creates it (the v0.3 fixture DDL predates it)
const DDL_NOTES = readFileSync(join(here, '..', '..', '..', '..', 'deploy', 'sql', 'v0.3.4', 'upgrade.sql'), 'utf8');

/** Written into every credential file; must never show up in a package or in the script's output. */
export const SENTINEL = 'PFSENTINEL-c7e1d0a9';
/** Written into the step transcripts; must never show up in a package. */
export const STEP_MARKER = 'PFSTEPMARKER-55aa';

export const PI_ID = '0193a0b1-1111-7000-8000-00000000a001';
export const PI_ID2 = '0193a0b1-1111-7000-8000-00000000a002';
export const CLAUDE_ID = '6f1c2d3e-4b5a-4c6d-8e7f-000000000c01';
export const ALL_LOCAL = 'sessions,files,repos,work-items,memories,messages,capsules';
export const LONG_REL = `deep/${'d'.repeat(60)}/${'e'.repeat(60)}/long-name-file.txt`;

const sha = data => createHash('sha256').update(data).digest('hex');
export { sha };

function put(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  if (mode) chmodSync(path, mode);
}

export function gitIn(cwd, ...args) {
  const result = spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-c', 'init.defaultBranch=main',
    '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', env: gitEnv() });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${result.stderr}`);
  return result.stdout;
}

export function gitEnv(extra = {}) {
  return { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...extra };
}

function commitAll(cwd, message) {
  gitIn(cwd, 'add', '-A');
  gitIn(cwd, 'commit', '-q', '-m', message);
}

/** The credential files a v0.2.4 workstation may hold, each carrying the sentinel. */
function credentials(f) {
  let n = 0;
  const cred = path => put(path, `${SENTINEL}-${++n}\n`);
  for (const name of ['auth.json', 'models.json', 'mcp-auth.json', 'web-push.json']) cred(join(f.home, '.pi', 'agent', name));
  for (const name of ['.credentials.json', 'settings.json', 'settings.local.json']) cred(join(f.home, '.claude', name));
  cred(join(f.home, '.claude.json'));
  cred(join(f.home, '.config', 'polyforge', 'cli.toml'));
  cred(join(f.home, '.config', 'polyforge', 'cli-public.toml'));
  cred(join(f.home, '.config', 'polyforge', 'cells', 'team', 'machine-key'));
  cred(join(f.home, '.ssh', 'id_ed25519'));
  cred(join(f.home, '.ssh', 'config'));
  cred(join(f.home, '.config', 'gh', 'hosts.yml'));
  for (const name of ['.git-credentials', '.netrc', '.npmrc']) cred(join(f.home, name));
  cred(join(f.home, '.docker', 'config.json'));
  cred(join(f.data, 'machine-key'));
  cred(join(f.data, 'cells', 'default', 'machine-key'));
  cred(join(f.data, 'step-agent', 'auth.json'));
  cred(join(f.data, 'step-agent', 'models.json'));
  cred(join(f.data, 'claude-config', 'settings.json'));
  cred(join(f.data, 'claude-config', '.credentials.json'));
  cred(join(f.aihub, 'bootstrap-admin.key'));
  // Inside the export roots: the name rules are the second gate.
  cred(join(f.ws, '.env'));
  cred(join(f.ws, 'app', '.env.local'));
  cred(join(f.ws, 'certs', 'server.pem'));
  cred(join(f.ws, 'certs', 'server.key'));
  cred(join(f.ws, '.claude', 'settings.local.json'));
  cred(join(f.ws, 'deploy', 'id_rsa'));
  cred(join(f.ws, 'scratch', 'raw', '20261201T000000Z-batch-a1', 'token.key'));
}

function sessions(f) {
  const header = (id, ts, cwd) => JSON.stringify({ type: 'session', version: 3, id, timestamp: ts, cwd });
  const entry = (id, parentId, text) => JSON.stringify({ type: 'message', id, parentId, timestamp: '2026-11-01T10:00:01.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] } });
  // A live session mid-append: the last line has no newline yet.
  put(join(f.home, '.pi', 'agent', 'sessions', '--workspace--', `2026-11-01T10-00-00-000Z_${PI_ID}.jsonl`),
    `${header(PI_ID, '2026-11-01T10:00:00.000Z', '/workspace')}\n${entry('e1', null, 'hello pi')}\n{"type":"message","id":"e2","par`);
  put(join(f.home, '.pi', 'agent', 'sessions', '--workspace-notes--', `2026-11-02T08-00-00-000Z_${PI_ID2}.jsonl`),
    `${header(PI_ID2, '2026-11-02T08:00:00.000Z', '/workspace/notes')}\n${entry('e1', null, 'second')}\n`);
  put(join(f.home, '.pi', 'agent', 'sessions', '--workspace--', 'readme.txt'), 'not a session\n');
  const line = (type, extra) => JSON.stringify({ type, sessionId: CLAUDE_ID, cwd: '/workspace', timestamp: '2026-11-03T09:00:00.000Z', ...extra });
  const project = join(f.home, '.claude', 'projects', '-workspace');
  put(join(project, `${CLAUDE_ID}.jsonl`), `${line('user', { message: { role: 'user', content: 'hi claude' } })}\n${line('assistant', { message: { role: 'assistant', content: 'hello' } })}\n`);
  put(join(project, CLAUDE_ID, 'subagents', 'agent-a1.jsonl'), `${line('user', { isSidechain: true })}\n`);
  put(join(project, CLAUDE_ID, 'subagents', 'agent-a1.meta.json'), '{"agentType":"general"}\n');
  put(join(project, 'memory', 'MEMORY.md'), '# claude memory\n');
  put(join(f.home, '.pi', 'agent', 'claude-sessions.json'), `${JSON.stringify({ version: 1, sessions: [
    { id: CLAUDE_ID, cwd: '/workspace', name: 'Claude chat', model: 'opus', effort: 'default', created: '2026-11-03T09:00:00.000Z',
      modified: '2026-11-03T09:05:00.000Z', firstMessage: 'hi claude', usage: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 } },
  ] }, null, 2)}\n`);
  // Step transcripts (daemon-owned, under the data dir): never exported.
  put(join(f.data, 'step-agent-sessions', '--workspace-capsules-wi1--', 'step.jsonl'), `${header('step-1', '2026-11-04T00:00:00.000Z', '/workspace/capsules/wi1')}\n{"marker":"${STEP_MARKER}"}\n`);
  put(join(f.data, 'claude-config', 'projects', '-workspace-capsules-wi1', 'step.jsonl'), `{"marker":"${STEP_MARKER}"}\n`);
}

function workspace(f) {
  put(join(f.ws, 'AGENTS.md'), '# workspace notes\n');
  put(join(f.ws, 'notes', 'plan.md'), 'plan\n');
  put(join(f.ws, 'bin', 'run.sh'), '#!/bin/sh\necho run\n', 0o755);
  put(join(f.ws, '中文名.md'), '中文内容\n');
  put(join(f.ws, LONG_REL), 'long\n');
  put(join(f.ws, 'empty.txt'), '');
  put(join(f.ws, '.polyforge', 'workflows', 'mylane', 'workflow.yaml'), 'name: mylane\n');
  symlinkSync('AGENTS.md', join(f.ws, 'link-to-agents'));
  put(join(f.ws, 'capsules', 'workstation-1', 'capsule.json'), '{"never":"exported"}\n');
  // scratch: three categories, a loose top-level file, an earlier export batch
  put(join(f.ws, 'scratch', 'raw', '20261201T000000Z-batch-a1', 'data.json'), '{"raw":1}\n');
  put(join(f.ws, 'scratch', 'tasks', 'task-t1', 'out.log'), 'task log\n');
  put(join(f.ws, 'scratch', 'sessions', '20261202T000000Z-s1', 'notes.md'), 'session scratch\n');
  put(join(f.ws, 'scratch', 'loose.txt'), 'loose\n');
  put(join(f.ws, 'scratch', 'raw', '20261130T000000Z-v02-export-deadbeef', 'pf-v02-export-old.tar.gz'), 'old package\n');
  const old = new Date('2026-11-20T00:00:00Z');
  utimesSync(join(f.ws, 'scratch', 'tasks', 'task-t1', 'out.log'), old, old);

  // .repo/proj: pushed main, an unpushed feature commit, a tracked change, untracked files (one a credential)
  const origin = join(f.root, 'remotes', 'proj.git');
  mkdirSync(origin, { recursive: true });
  gitIn(origin, 'init', '-q', '--bare');
  const proj = join(f.ws, '.repo', 'proj');
  mkdirSync(proj, { recursive: true });
  gitIn(proj, 'init', '-q');
  put(join(proj, 'README.md'), 'proj v1\n');
  commitAll(proj, 'v1');
  gitIn(proj, 'remote', 'add', 'origin', origin);
  gitIn(proj, 'push', '-q', '-u', 'origin', 'main');
  gitIn(proj, 'checkout', '-q', '-b', 'feature');
  put(join(proj, 'feature.txt'), 'unpushed work\n');
  // v2: the repository's own declarations (the credentials it needs, its rebuildable directories)
  put(join(proj, '.polyforge', 'environment.json'), `${JSON.stringify({ format: 'pf-environment/1', credentials: [{ name: 'github-ssh', purpose: 'push to the git host' },
    { name: 'Bad_Name', purpose: 'not a host credential name' }, { name: 'two-lines', purpose: 'first\nsecond' }] })}\n`);
  put(join(proj, '.polyforge', 'capsule-gc.conf'), 'rebuild_dir=gen/out\n');
  commitAll(proj, 'unpushed feature');
  // v2: the capsule directory is itself a repository (its chain, pushed to the hub), holding a worktree of .repo/proj whose
  // own branch is one unpushed commit ahead
  const chainOrigin = join(f.root, 'remotes', 'chain.git');
  mkdirSync(chainOrigin, { recursive: true });
  gitIn(chainOrigin, 'init', '-q', '--bare');
  const chain = join(f.ws, 'capsules', 'workstation-1');
  gitIn(chain, 'init', '-q');
  put(join(chain, '.gitignore'), 'repos/\n');
  commitAll(chain, 'chain');
  gitIn(chain, 'remote', 'add', 'origin', chainOrigin);
  gitIn(chain, 'push', '-q', '-u', 'origin', 'main');
  const worktree = join(f.ws, 'capsules', 'workstation-1', 'repos', 'proj');
  gitIn(proj, 'worktree', 'add', '-q', '-b', 'wi-1', worktree, 'main');
  put(join(worktree, 'wi.txt'), 'capsule work\n');
  commitAll(worktree, 'capsule work');
  put(join(proj, 'README.md'), 'proj v1\nlocal edit\n');
  put(join(proj, 'notes.txt'), 'untracked notes\n');
  put(join(proj, '.env'), `${SENTINEL}-repo\n`);
  gitIn(proj, 'remote', 'set-url', 'origin', `https://user:${SENTINEL}@example.test/proj.git`);

  // v2: a scratch entry with documents, other files, everything rebuildable and a clone of proj with an unpushed branch
  const s2 = join(f.ws, 'scratch', 'sessions', '20261203T000000Z-s2');
  put(join(s2, 'report.md'), '# report\n');
  put(join(s2, 'diagram.svg'), '<svg/>\n');
  put(join(s2, 'data.bin'), 'binary\n');
  put(join(s2, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  put(join(s2, 'dist', 'app.js'), 'built\n');
  put(join(s2, 'run.log'), 'log\n');
  put(join(s2, 'logs', 'x.txt'), 'log dir\n');
  put(join(s2, 'logs', 'metrics.md'), '# metrics\n');
  put(join(s2, 'image.tar.zst'), 'zst\n');
  put(join(s2, 'gen', 'out', 'big.bin'), 'generated\n');
  gitIn(s2, 'clone', '-q', origin, 'proj-copy');
  const copy = join(s2, 'proj-copy');
  gitIn(copy, 'checkout', '-q', '-b', 'experiment');
  put(join(copy, 'exp.txt'), 'experiment\n');
  commitAll(copy, 'experiment');
  gitIn(copy, 'remote', 'set-url', 'origin', 'https://example.test/proj.git');

  // .repo/clean: everything pushed, nothing changed
  const cleanOrigin = join(f.root, 'remotes', 'clean.git');
  mkdirSync(cleanOrigin, { recursive: true });
  gitIn(cleanOrigin, 'init', '-q', '--bare');
  const clean = join(f.ws, '.repo', 'clean');
  mkdirSync(clean, { recursive: true });
  gitIn(clean, 'init', '-q');
  put(join(clean, 'a.txt'), 'a\n');
  commitAll(clean, 'a');
  gitIn(clean, 'remote', 'add', 'origin', cleanOrigin);
  gitIn(clean, 'push', '-q', '-u', 'origin', 'main');

  // a nested repository outside .repo, no remote
  const sub = join(f.ws, 'tools', 'sub');
  mkdirSync(sub, { recursive: true });
  gitIn(sub, 'init', '-q');
  put(join(sub, 'tool.py'), 'print(1)\n');
  commitAll(sub, 'tool');
}

/** A v0.2.4 AIHub database (the verbatim DDL) with the rows the export reads; returns the open writer connection. */
function database(f) {
  mkdirSync(f.aihub, { recursive: true });
  const db = new DatabaseSync(join(f.aihub, 'aihub.db'));
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(DDL);
  const t = '2026-11-01T00:00:00Z';
  db.prepare("INSERT INTO users VALUES ('usr_ws','Workstation','workstation@polyforge.local','human','writer',?)").run(t);
  db.prepare("INSERT INTO api_keys (id,user_id,name,key_hash,created_at) VALUES ('key_1','usr_ws','default',?,?)").run(sha('not-a-real-key'), t);
  db.prepare("INSERT INTO projects (id,name,created_at,updated_at) VALUES ('prj_ws','workstation',?,?),('prj_other','other',?,?)").run(t, t, t, t);
  const wi = db.prepare(`INSERT INTO work_items (id,seq,project_id,goal,content,status,reporter,bundle_name,created_at,updated_at,closed_at)
    VALUES (?,?,?,?,?,?,'usr_ws',?,?,?,?)`);
  wi.run('wi_paused', 1, 'prj_ws', 'paused goal', 'body', 'paused', 'develop', t, t, null);
  wi.run('wi_running', 2, 'prj_ws', 'running goal', 'body', 'running', 'develop', t, t, null);
  wi.run('wi_queued', 3, 'prj_ws', 'queued goal', 'body', 'queued', null, t, t, null);
  wi.run('wi_blocked', 4, 'prj_ws', 'blocked goal', 'body', 'blocked', 'develop', t, t, null);
  wi.run('wi_done', 5, 'prj_ws', 'done goal', 'body', 'wrapped', 'develop', t, t, t);
  wi.run('wi_other', 1, 'prj_other', 'other goal', 'body', 'paused', 'develop', t, t, null);
  const ev = db.prepare('INSERT INTO wi_events (work_item_id,created_at,actor,event_type,payload) VALUES (?,?,?,?,?)');
  ev.run('wi_paused', t, 'usr_ws', 'step_started', '{"step":"analyze"}');
  ev.run('wi_paused', t, 'usr_ws', 'step_started', '{"step":"build"}');
  ev.run('wi_paused', t, 'usr_ws', 'paused', 'not json');
  db.prepare("INSERT INTO wi_comments (id,work_item_id,author,body,created_at) VALUES ('cmt_1','wi_paused','usr_ws','a comment',?)").run(t);
  db.prepare("INSERT INTO wi_comments (id,work_item_id,author,body,reply_to,created_at) VALUES ('cmt_2','wi_paused','usr_ws','a reply','cmt_1',?)").run(t);
  db.prepare("INSERT INTO wi_dependencies VALUES ('wi_paused','wi_queued','blocks',?)").run(t);
  db.prepare("UPDATE work_items SET labels = '[\"migr\"]', attrs = '{\"x\":{\"y\":1}}', priority = 'high', milestone = 'm1', parent_id = 'wi_done', repo_inventory = '[{\"name\":\"proj\"}]' WHERE id = 'wi_paused'").run();
  const mem = db.prepare(`INSERT INTO memories (id,project_id,owner_user_id,work_item_id,type,title,visibility,authority_path,content_sha,content_len,status,created_at,updated_at,content)
    VALUES (?,'prj_ws','usr_ws',?,'fact.test',?,'project','memory/x',?,?,?,?,?,?)`);
  mem.run('mem_1', 'wi_paused', 'one', sha('MEMBODY-one'), 11, 'active', t, t, 'MEMBODY-one');
  mem.run('mem_2', null, 'two', sha('MEMBODY-two'), 11, 'active', t, t, 'MEMBODY-two');
  mem.run('mem_3', null, 'gone', sha('MEMBODY-gone'), 12, 'redacted', t, t, 'MEMBODY-gone');
  db.prepare("INSERT INTO memory_fts (mem_id, body) VALUES ('mem_1','MEMBODY-one'),('mem_2','MEMBODY-two')").run();
  db.prepare("UPDATE memories SET tags = '[\"t1\"]', related = '[\"mem_2\"]' WHERE id = 'mem_1'").run();
  db.prepare("INSERT INTO conversations (id,direct_key,created_at) VALUES ('cnv_1','usr_a|usr_ws',?)").run(t);
  db.prepare("INSERT INTO messages (id,conversation_id,sender_id,text,created_at) VALUES ('msg_1','cnv_1','usr_ws','MSGBODY-team',?)").run(t);
  return db;
}

function capsules(f) {
  const work = join(f.root, 'capsule-work');
  mkdirSync(work, { recursive: true });
  gitIn(work, 'init', '-q');
  put(join(work, 'capsule.json'), '{"bundle_name":"develop"}\n');
  commitAll(work, 'capsule');
  for (const wi of ['wi_paused', 'wi_running']) {
    const bare = join(f.aihub, 'git', `${wi}.git`);
    mkdirSync(bare, { recursive: true });
    gitIn(bare, 'init', '-q', '--bare');
    gitIn(work, 'push', '-q', bare, `HEAD:refs/heads/main`, `HEAD:refs/pf-task/${wi}/1`, `HEAD:refs/pf-wip/${wi}`);
  }
  const empty = join(f.aihub, 'git', 'wi_blocked.git');
  mkdirSync(empty, { recursive: true });
  gitIn(empty, 'init', '-q', '--bare');
}

/**
 * The fake pf: answers a call with answers/<args, non-alphanumerics as _>.json when that file exists, logs every call,
 * refuses the rest (exit 2) — so a write verb would fail loudly.
 */
function fakePf(f) {
  const answers = join(f.root, 'answers');
  mkdirSync(answers, { recursive: true });
  answer(f, ['version'], { version: 'v0.2.4' });
  if (f.mode === 'local') {
    setStatus(f, { machine_id: 'm1', auto: false, jobs: [{ work_item_id: 'wi_paused', slug: 'workstation#1', status: 'paused' }],
      queue: { pending: 0, running: 0, max_concurrent: 4 }, env_names: ['ANTHROPIC_API_KEY'] });
  } else {
    // The team AIHub: one paused ticket this machine holds, one blocked ticket whose capsule dir is still here, one
    // paused ticket of another machine.
    setStatus(f, { machine_id: 'm-ext', auto: false, jobs: [{ work_item_id: 'wi_ext1', slug: 'team#7', status: 'paused' }],
      queue: { pending: 0, running: 0 }, cells: [{ profile: 'default', machine_id: 'm-ext' }] });
    answer(f, ['queue', '--status', 'running', '--limit', '200'], { items: [], total: 0 });
    answer(f, ['queue', '--status', 'paused', '--limit', '200'], { items: [
      { id: 'wi_ext1', slug: 'team#7', project: 'team', status: 'paused', bundle_name: 'develop', session_machine: 'm-ext', clean_pause: true, goal: 'secret goal one' },
      { id: 'wi_elsewhere', slug: 'team#8', project: 'team', status: 'paused', bundle_name: 'develop', session_machine: 'm-other', goal: 'not ours' },
    ], total: 2 });
    answer(f, ['queue', '--status', 'blocked', '--limit', '200'], { items: [
      { id: 'wi_ext2', slug: 'team#9', project: 'team', status: 'blocked', bundle_name: 'review', session_machine: null, goal: 'secret goal two' },
    ], total: 1 });
    answer(f, ['watch', 'wi_ext1', '--once'], { work_item: 'wi_ext1', execution: { workflow_status: 'paused', current_step: 'build' } });
    answer(f, ['watch', 'wi_ext2', '--once'], { work_item: 'wi_ext2', execution: { workflow_status: 'blocked', current_step: 'verify' } });
    put(join(f.ws, 'capsules', 'team-9', 'capsule.json'), '{"never":"exported"}\n');
  }
  put(f.pf, fakePfScript(f.root), 0o755);
}

/**
 * The fake pf's script under `root`: logs every call; refuses a queue --limit outside 1..200 as pf v0.2.4 and v0.3 do
 * (exit 1, nothing sent); answers a call from answers/<args, non-alphanumerics as _>.json; refuses the rest (exit 2).
 */
function fakePfScript(root) {
  return `#!/bin/sh
printf '%s\\n' "$*" >> '${join(root, 'pf-calls.log')}'
case " $* " in *' queue '*' --limit '*)
  limit=$(printf '%s\\n' "$*" | sed -n 's/.* --limit \\([^ ]*\\).*/\\1/p')
  case "$limit" in ''|*[!0-9]*) limit=0 ;; esac
  if [ "$limit" -lt 1 ] || [ "$limit" -gt 200 ]; then echo 'queue: --limit must be 1..200' >&2; exit 1; fi ;;
esac
key=$(printf '%s' "$*" | tr -c 'A-Za-z0-9' '_')
if [ -f '${join(root, 'answers')}/'"$key.json" ]; then cat '${join(root, 'answers')}/'"$key.json"; exit 0; fi
echo "fake pf: unexpected $*" >&2
exit 2
`;
}

/** Makes the fake pf answer `pf --json <args…>` with `value`. */
export function answer(f, args, value) {
  const key = ['--json', ...args].join(' ').replace(/[^A-Za-z0-9]/g, '_');
  writeFileSync(join(f.root, 'answers', `${key}.json`), JSON.stringify(value));
}

export function setStatus(f, status) {
  answer(f, ['ops', 'status'], status);
}

/** Builds a whole fake v0.2.4 workstation under `root` in the given mode. */
export function makeWorkstation(root, mode) {
  const f = { root, mode, home: join(root, 'home'), data: join(root, 'home', '.local', 'share', 'polyforge'),
    aihub: join(root, 'aihub'), ws: join(root, 'workspace'), pf: join(root, 'bin', 'pf'), sys: join(root, 'sys') };
  // The image's read-only seed (its version is the image's) and the components volume's current link.
  put(join(f.sys, 'opt', 'polyforge', 'seed', 'releases', 'v0.2.4', 'package.json'), '{}');
  mkdirSync(join(f.sys, 'components', 'releases', 'v0.2.4'), { recursive: true });
  symlinkSync('releases/v0.2.4', join(f.sys, 'components', 'current'));
  put(join(f.data, 'workstation', 'first-boot.json'), `${JSON.stringify({ phase: 'done', mode, defaultCell: 'default',
    server: mode === 'local' ? 'http://127.0.0.1:8420' : 'https://hub.example.test:8443/', project: mode === 'local' ? 'workstation' : 'team',
    userReady: true, keyReady: true, imageManaged: true, updatedAt: '2026-11-01T00:00:00Z' })}\n`);
  credentials(f);
  sessions(f);
  workspace(f);
  f.db = database(f);
  if (mode === 'local') capsules(f);
  fakePf(f);
  return f;
}

/** Every record of one JSONL member of a package. */
export function jsonl(member) {
  return member.data.toString('utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

export const V03 = {
  pi: '0b5d2c1e-7a3f-4b2c-8d1e-000000000301',
  claude: '0b5d2c1e-7a3f-4b2c-8d1e-000000000302',
  other: '0b5d2c1e-7a3f-4b2c-8d1e-000000000303',
  author: '0b5d2c1e-7a3f-4b2c-8d1e-000000000304',
  native: '0193b0b1-2222-7000-8000-00000000b001',
};

/**
 * A v0.3 host: station state (<state>/sessions/<uuid>/{meta.json,runtime/…}, a secret under <state>/imports), the
 * built-in AIHub at <state>/aihub/data (current schema), Claude transcripts in the station HOME, one workspace.
 */
export function makeV03Host(root) {
  const state = join(root, 'state');
  const f = { root, platform: 'v0.3', mode: 'local', home: join(root, 'home'), data: join(root, 'home', '.local', 'share', 'polyforge'),
    state, aihub: join(state, 'aihub', 'data'), ws: join(root, 'ws'), pf: join(root, 'bin', 'pf'), sys: join(root, 'sys') };
  put(join(f.sys, 'opt', 'polyforge', 'bootstrap', 'base.json'), JSON.stringify({ level: 3, version: '0.3.0-dev.27', platform: 'linux/amd64', node: '24.22.2', stage0: 2 }));
  put(join(state, 'components', 'selection.json'), JSON.stringify({ current: { version: '0.3.0-dev.28', id: '0.3.0-dev.28-abc' }, previous: null }));
  put(join(f.aihub, 'schema.json'), JSON.stringify({ versions: ['v0.3.0'] }));
  credentials(f);
  put(join(state, 'imports', 'deadbeef', 'token'), `{"token":"${SENTINEL}-token"}`);
  put(join(state, 'aihub', '.issue', 'key'), `${SENTINEL}-hubkey\n`);
  put(join(state, 'harness-env.json'), JSON.stringify({ pi: { OWN_KEY: `${SENTINEL}-pi-env` } }));
  const meta = (id, extra) => put(join(state, 'sessions', id, 'meta.json'), JSON.stringify({ id, createdAt: 1764700000000, inFlight: false, ...extra }));
  const piHeader = (cwd) => JSON.stringify({ type: 'session', version: 3, id: V03.native, timestamp: '2026-12-01T00:00:00.000Z', cwd });
  meta(V03.pi, { harness: 'pi', cwd: f.ws, firstMessage: 'hello v03', title: 'Pi 会话' });
  put(join(state, 'sessions', V03.pi, 'runtime', `2026-12-01T00-00-00-000Z_${V03.native}.jsonl`), `${piHeader(f.ws)}\n{"type":"message","id":"e1","parentId":null}\n`);
  put(join(state, 'sessions', V03.pi, 'history.jsonl'), '{"projection":true}\n');
  meta(V03.claude, { harness: 'claude', cwd: join(f.ws, 'notes'), title: 'Claude 会话', archived: true });
  put(join(f.home, '.claude', 'projects', '-ws-notes', `${V03.claude}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: V03.claude, cwd: join(f.ws, 'notes'), timestamp: '2026-12-02T00:00:00.000Z' })}\n`);
  put(join(f.home, '.claude', 'projects', '-ws-notes', V03.claude, 'subagents', 'agent-x.jsonl'), '{"sidechain":true}\n');
  put(join(f.home, '.claude', 'projects', '-elsewhere', 'f00dfeed-0000-4000-8000-000000000999.jsonl'), '{"other":"workspace"}\n');
  meta(V03.other, { harness: 'pi', cwd: join(root, 'elsewhere') });
  put(join(state, 'sessions', V03.other, 'runtime', 'x.jsonl'), `${piHeader(join(root, 'elsewhere'))}\n`);
  meta(V03.author, { harness: 'pi', cwd: f.ws, kind: 'workflow-author', draftId: 'draft1' });
  put(join(state, 'sessions', V03.author, 'runtime', 'y.jsonl'), `${piHeader(f.ws)}\n`);
  put(join(state, 'sessions', '.new-abc123', 'meta.json'), '{}');
  put(join(f.ws, 'AGENTS.md'), '# v03 workspace\n');
  put(join(f.ws, 'notes', 'n.md'), 'note\n');
  put(join(f.ws, 'scratch', 'tasks', 't9', 'out.log'), 'log\n');

  mkdirSync(f.aihub, { recursive: true });
  const db = new DatabaseSync(join(f.aihub, 'aihub.db'));
  db.exec(`PRAGMA journal_mode=WAL; ${DDL_V030}`);
  const t = '2026-12-01T00:00:00Z';
  db.prepare("INSERT INTO users VALUES ('usr_admin','Host Admin','admin@polyforge.local','human','admin',?)").run(t);
  db.prepare("INSERT INTO projects (id,name,created_at,updated_at) VALUES ('prj_pf','polyforge',?,?)").run(t, t);
  const wi = db.prepare(`INSERT INTO work_items (id,seq,project_id,goal,content,status,reporter,bundle_name,created_at,updated_at)
    VALUES (?,?,'prj_pf',?,?,?,'usr_admin',?,?,?)`);
  wi.run('wi_v3open', 1, 'v03 open goal', 'body', 'paused', 'develop', t, t);
  wi.run('wi_v3done', 2, 'v03 done goal', 'body', 'wrapped', 'develop', t, t);
  db.prepare("INSERT INTO conversations (id,kind,name,created_by,created_at) VALUES ('cnv_g','group','team room','usr_admin',?)").run(t);
  db.prepare("INSERT INTO conversation_members (conversation_id,user_id,joined_at) VALUES ('cnv_g','usr_admin',?)").run(t);
  db.prepare("INSERT INTO messages (id,conversation_id,sender_id,text,created_at) VALUES ('msg_g','cnv_g','usr_admin','group hello',?)").run(t);
  db.prepare(`INSERT INTO memories (id,project_id,owner_user_id,type,title,visibility,authority_path,content_sha,content_len,status,created_at,updated_at,content)
    VALUES ('mem_v3','prj_pf','usr_admin','fact.v03','v03','project','memory/v3',?,5,'active',?,?,'v03 m')`).run(sha('v03 m'), t, t);
  db.exec(DDL_NOTES);
  const note = db.prepare(`INSERT INTO wi_notes (id,work_item_id,kind,title,body,evidence,step,round,spawn,machine_id,dedup,noted_at,created_at,state,
    mark_reason,marked_at,resolution_reason,resolved_by,resolved_at,resolved_basis,followup_wi_id,defer_milestone,defer_wi_id)
    VALUES (?,?,?,?,?,?,?,?,?,'m-host',?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  note.run('win_v3b', 'wi_v3open', 'question', 'keep the old name?', 'both work', 'go test 0', 'build', 2, 3, 'd2', '2026-12-01T00:02:00Z', t, 'pending',
    'needs a person', '2026-12-01T00:03:00Z', null, null, null, null, null, null, null);
  note.run('win_v3a', 'wi_v3done', 'decision', 'chose the safe default', '', '', 'plan', 1, 1, 'd1', '2026-12-01T00:01:00Z', t, 'agreed',
    null, null, 'fine', 'usr_admin', '2026-12-01T00:04:00Z', 'reporter', null, null, null);
  db.close();
  const work = join(root, 'capsule-work');
  mkdirSync(work, { recursive: true });
  gitIn(work, 'init', '-q');
  put(join(work, 'capsule.json'), '{"bundle_name":"develop"}\n');
  commitAll(work, 'capsule');
  const bare = join(f.aihub, 'git', 'wi_v3open.git');
  mkdirSync(bare, { recursive: true });
  gitIn(bare, 'init', '-q', '--bare');
  gitIn(work, 'push', '-q', bare, 'HEAD:refs/heads/main');
  mkdirSync(join(root, 'answers'), { recursive: true });
  answer(f, ['version'], { version: 'v0.3.0-dev.28' });
  setStatus(f, { machine_id: 'm-host', auto: false, jobs: [], queue: { pending: 0, running: 0 } });
  put(f.pf, fakePfScript(root), 0o755);
  return f;
}

/** The flags a v0.3 export runs with when it is not relying on PF_STATION_STATE and the cwd. */
export function hostFlags(f) {
  return ['--home', f.home, '--pi-agent-dir', join(f.home, '.pi', 'agent'), '--claude-dir', join(f.home, '.claude'), '--pf', f.pf, '--system-root', f.sys];
}

export const BARE = {
  pi: '0193c0b1-3333-7000-8000-00000000c001',
  piNotes: '0193c0b1-3333-7000-8000-00000000c002',
  piOther: '0193c0b1-3333-7000-8000-00000000c003',
  piCapsule: '0193c0b1-3333-7000-8000-00000000c004',
  claude: '7a1c2d3e-4b5a-4c6d-8e7f-0000000b0c01',
  claudeNotes: '7a1c2d3e-4b5a-4c6d-8e7f-0000000b0c02',
  claudeStep: '7a1c2d3e-4b5a-4c6d-8e7f-0000000b0c03',
  claudeOther: '7a1c2d3e-4b5a-4c6d-8e7f-0000000b0c04',
  claudeDeep: '7a1c2d3e-4b5a-4c6d-8e7f-0000000b0c05',
};
/** Written into everything of the other registered workspace; must never show up in a bare-metal package. */
export const OTHER_MARKER = 'PFOTHERWS-9e1f';
export const TEAM_SERVER = 'https://hub.example.test:8443';
export const PUBLIC_SERVER = 'https://public.example.test';

/**
 * A bare-metal pf (pf and its daemon straight on the host, no workstation, no station): the pf data dir in the Cell
 * layout (layout-version, cells/<profile>/), the Cell files in ~/.config/polyforge (credentials: never read), two
 * registered workspaces — team-ws (Cell default, project team on the team AIHub) and other-ws (Cell public, project
 * polyforge) — and the operator's Pi and Claude stores holding sessions of both and of subdirectories: a Claude session
 * at a capsule's root is a step's (STEP_MARKER); a Pi session there and a Claude session deeper in a capsule are the
 * operator's own. The fake pf answers `cell list` and each Cell's `config list` as pf does (api_key only as `set`).
 * `mapTwice`: Cell public maps team-ws too (project polyforge); `cellList: false`: pf cannot list the Cells.
 */
export function makeBareMetal(root, { mapTwice = false, cellList = true } = {}) {
  const f = { root, mode: 'external', platform: 'bare-metal', home: join(root, 'home'), data: join(root, 'home', '.local', 'share', 'polyforge'),
    cfg: join(root, 'home', '.config', 'polyforge'), aihub: join(root, 'no-aihub'), ws: join(root, 'code', 'team-ws'),
    other: join(root, 'code', 'other-ws'), pf: join(root, 'bin', 'pf'), sys: join(root, 'sys') };
  put(join(f.data, 'layout-version'), 'cells-v1\n');
  put(join(f.data, 'decisions.json'), '[]\n');
  put(join(f.data, 'cells', 'default', 'daemon-id'), 'd-bare\n');
  put(join(f.data, 'cells', 'public', 'daemon-id'), 'd-pub\n');
  credentials(f);
  for (const name of ['auth.json', 'models.json']) put(join(f.data, 'cells', 'default', 'step-agent', name), `${SENTINEL}-cell-${name}\n`);
  put(join(f.data, 'cells', 'public', 'machine-key'), `${SENTINEL}-public-key\n`);
  put(join(f.data, 'cells', 'default', 'step-agent-sessions', '--team-ws-capsules-team-7--', 'step.jsonl'), `{"marker":"${STEP_MARKER}"}\n`);

  const header = (id, cwd) => JSON.stringify({ type: 'session', version: 3, id, timestamp: '2026-11-10T10:00:00.000Z', cwd });
  const message = text => JSON.stringify({ type: 'message', id: 'e1', parentId: null, timestamp: '2026-11-10T10:00:01.000Z',
    message: { role: 'user', content: [{ type: 'text', text }] } });
  const pi = (id, cwd, text, tail = '') => put(join(f.home, '.pi', 'agent', 'sessions', `--${cwd.slice(1).replaceAll('/', '-')}--`,
    `2026-11-10T10-00-00-000Z_${id}.jsonl`), `${header(id, cwd)}\n${message(text)}\n${tail}`);
  pi(BARE.pi, f.ws, 'hello bare pi', '{"type":"message","id":"e2","par');
  pi(BARE.piNotes, join(f.ws, 'notes'), 'notes pi');
  pi(BARE.piOther, f.other, OTHER_MARKER);
  pi(BARE.piCapsule, join(f.ws, 'capsules', 'team-7'), 'pi in a capsule');
  const claude = (id, cwd, text) => {
    const dir = join(f.home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    put(join(dir, `${id}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: id, cwd, timestamp: '2026-11-11T09:00:00.000Z', message: { role: 'user', content: text } })}\n`);
    return dir;
  };
  const wsProject = claude(BARE.claude, f.ws, 'hello bare claude');
  put(join(wsProject, BARE.claude, 'subagents', 'agent-b1.jsonl'), '{"isSidechain":true}\n');
  put(join(wsProject, 'memory', 'MEMORY.md'), '# claude memory of the workspace\n');
  claude(BARE.claudeNotes, join(f.ws, 'notes'), 'notes claude');
  claude(BARE.claudeStep, join(f.ws, 'capsules', 'team-7'), STEP_MARKER);
  claude(BARE.claudeDeep, join(f.ws, 'capsules', 'team-7', 'repos', 'proj'), 'claude in a capsule worktree');
  const otherProject = claude(BARE.claudeOther, f.other, OTHER_MARKER);
  put(join(otherProject, BARE.claudeOther, 'subagents', 'agent-o.jsonl'), `{"x":"${OTHER_MARKER}"}\n`);
  symlinkSync('agent-o.jsonl', join(otherProject, BARE.claudeOther, 'subagents', 'link'));
  put(join(otherProject, 'memory', 'MEMORY.md'), `${OTHER_MARKER}\n`);
  put(join(f.home, '.pi', 'agent', 'claude-sessions.json'), `${JSON.stringify({ version: 1, sessions: [
    { id: BARE.claude, cwd: f.ws, name: 'Bare chat', created: '2026-11-11T09:00:00.000Z', modified: '2026-11-11T09:05:00.000Z' },
    { id: BARE.claudeOther, cwd: f.other, name: OTHER_MARKER },
  ] })}\n`);

  put(join(f.ws, 'AGENTS.md'), '# team workspace\n');
  put(join(f.ws, 'notes', 'plan.md'), 'plan\n');
  put(join(f.ws, '.polyforge', 'workflows', 'mylane', 'workflow.yaml'), 'name: mylane\n');
  put(join(f.ws, 'capsules', 'team-7', 'capsule.json'), '{"never":"exported"}\n');
  put(join(f.ws, 'capsules', 'team-9', 'capsule.json'), '{"never":"exported"}\n');
  put(join(f.ws, 'scratch', 'raw', '20261201T000000Z-batch-a1', 'data.json'), '{"raw":1}\n');
  put(join(f.ws, 'scratch', 'tasks', 'task-t1', 'out.log'), 'task log\n');
  put(join(f.ws, 'scratch', 'tasks', 'task-t1', 'summary.md'), 'task summary\n');
  const origin = join(root, 'remotes', 'proj.git');
  mkdirSync(origin, { recursive: true });
  gitIn(origin, 'init', '-q', '--bare');
  const proj = join(f.ws, '.repo', 'proj');
  mkdirSync(proj, { recursive: true });
  gitIn(proj, 'init', '-q');
  put(join(proj, 'README.md'), 'proj v1\n');
  commitAll(proj, 'v1');
  gitIn(proj, 'remote', 'add', 'origin', origin);
  gitIn(proj, 'push', '-q', '-u', 'origin', 'main');
  put(join(proj, 'feature.txt'), 'unpushed work\n');
  commitAll(proj, 'unpushed feature');
  gitIn(proj, 'remote', 'set-url', 'origin', `https://user:${SENTINEL}@example.test/proj.git`);

  put(join(f.other, 'AGENTS.md'), `${OTHER_MARKER}\n`);

  mkdirSync(join(root, 'answers'), { recursive: true });
  answer(f, ['version'], { version: 'v0.3.0-dev.28' });
  setStatus(f, { machine_id: 'm-bare', auto: false, workspaces: [f.ws, f.other], jobs: [{ work_item_id: 'wi_ext1', slug: 'team#7', status: 'paused' }],
    queue: { pending: 0, running: 0 }, cells: [{ profile: 'default', machine_id: 'm-bare' }, { profile: 'public', machine_id: 'm-pub' }] });
  if (cellList) {
    answer(f, ['cell', 'list'], { dir: f.cfg, index: [], profiles: [
      { profile: 'default', file: join(f.cfg, 'cli.toml'), state: 'serving', valid: true, server: TEAM_SERVER, workspaces: [f.ws] },
      { profile: 'public', file: join(f.cfg, 'cli-public.toml'), state: 'serving', valid: true, server: PUBLIC_SERVER, workspaces: mapTwice ? [f.ws, f.other] : [f.other] },
      { profile: 'old', file: join(f.cfg, 'cli-old.toml'), state: 'removed', valid: false, server: 'https://old.example.test', workspaces: [f.ws] },
    ] });
  }
  const section = (path, projects) => ({ key: `[workspace."${path}"]`, value: projects, source: 'file', section: true, class: 'section' });
  const items = server => [{ key: 'server', value: server, source: 'file', class: 'restart' }, { key: 'api_key', set: true, source: 'file', class: 'restart' }];
  answer(f, ['--profile', 'default', 'config', 'list'], { file: { exists: true }, items: [...items(TEAM_SERVER), section(f.ws, 'team')], memory_policy: {} });
  answer(f, ['--profile', 'public', 'config', 'list'], { file: { exists: true }, items: [...items(PUBLIC_SERVER),
    ...(mapTwice ? [section(f.ws, 'polyforge')] : []), section(f.other, 'polyforge')], memory_policy: {} });
  answer(f, ['queue', '--status', 'running', '--limit', '200'], { items: [], total: 0 });
  answer(f, ['queue', '--status', 'paused', '--limit', '200'], { items: [
    { id: 'wi_ext1', slug: 'team#7', project: 'team', status: 'paused', bundle_name: 'develop', session_machine: 'm-bare', goal: 'secret goal one' },
    { id: 'wi_elsewhere', slug: 'team#8', project: 'team', status: 'paused', bundle_name: 'develop', session_machine: 'm-other', goal: 'not ours' },
  ], total: 2 });
  answer(f, ['queue', '--status', 'blocked', '--limit', '200'], { items: [
    { id: 'wi_ext2', slug: 'team#9', project: 'team', status: 'blocked', bundle_name: 'review', session_machine: null, goal: 'secret goal two' },
  ], total: 1 });
  answer(f, ['watch', 'wi_ext1', '--once'], { work_item: 'wi_ext1', execution: { workflow_status: 'paused', current_step: 'build' } });
  answer(f, ['watch', 'wi_ext2', '--once'], { work_item: 'wi_ext2', execution: { workflow_status: 'blocked', current_step: 'verify' } });
  put(f.pf, fakePfScript(root), 0o755);
  return f;
}

/** The flags a bare-metal export runs with in tests: the fake HOME and pf; the workspace comes from pf and the cwd. */
export function bareFlags(f) {
  return ['--home', f.home, '--pf', f.pf, '--aihub-dir', f.aihub, '--system-root', f.sys];
}

export function locationFlags(f) {
  return ['--home', f.home, '--workspace', f.ws, '--data-dir', f.data, '--aihub-dir', f.aihub,
    '--pi-agent-dir', join(f.home, '.pi', 'agent'), '--claude-dir', join(f.home, '.claude'), '--pf', f.pf, '--system-root', f.sys];
}

/**
 * The read-only tools the environment snapshot runs, faked (export-v02.mjs never reaches this machine's own mise, dpkg,
 * docker or harnesses in tests): every export child gets FAKE_TOOLS first on its PATH.
 */
export const FAKE_TOOLS = mkdtempSync(join(tmpdir(), 'pf-export-tools-'));
process.on('exit', () => rmSync(FAKE_TOOLS, { recursive: true, force: true }));
export const FAKE_IMAGE = `sha256:${'a'.repeat(64)}`;
const tool = (name, body) => put(join(FAKE_TOOLS, name), `#!/bin/sh\n${body}\n`, 0o755);
tool('mise', `[ "$*" = 'ls --installed --json' ] || exit 2\necho '{"node":[{"version":"24.22.2","installed":true}],"go":[{"version":"1.26.11"},{"version":"1.27.4"}]}'`);
tool('dpkg-query', "printf 'jq\\t1.7.1-3\\nzstd\\t1.5.6+dfsg-1\\n'");
tool('docker', `case "$*" in
  'image ls -q --no-trunc') echo '${FAKE_IMAGE}'; echo '${FAKE_IMAGE}' ;;
  'image inspect ${FAKE_IMAGE}') echo '[{"Id":"${FAKE_IMAGE}","RepoTags":["caddy:2.10.2-alpine"],"RepoDigests":["caddy@sha256:${'b'.repeat(64)}"],"Config":{"Env":["SECRET=x"]}}]' ;;
  *) exit 2 ;;
esac`);
tool('node', 'echo v24.22.2');
tool('go', 'echo go version go1.26.11 linux/amd64');
tool('python3', 'echo Python 3.12.3');
tool('rustc', 'echo rustc 1.98.0');
tool('java', 'echo \'openjdk version "21.0.5" 2024-10-15\' >&2');
tool('pi', 'echo 0.70.0');
tool('claude', "echo '2.1.0 (Claude Code)'");
/** A PATH holding git and nothing else: every snapshot tool is missing. */
export const GIT_ONLY = mkdtempSync(join(tmpdir(), 'pf-export-gitonly-'));
process.on('exit', () => rmSync(GIT_ONLY, { recursive: true, force: true }));
symlinkSync(spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim(), join(GIT_ONLY, 'git'));

/** Runs the exporter as the AI would: a child process; answers the exit code, the parsed stdout JSON and the raw streams. */
export function runExport(f, args, { env: extra = {}, cwd = f.root } = {}) {
  const env = gitEnv({ HOME: f.home, PATH: `${FAKE_TOOLS}:${process.env.PATH}` });
  delete env.PI_CODING_AGENT_DIR;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.POLYFORGE_DATA_DIR;
  delete env.PF_STATION_STATE;
  Object.assign(env, extra);
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env, cwd, maxBuffer: 256 * 1024 * 1024 });
  let json = null;
  try { json = JSON.parse(result.stdout); } catch { /* reported by the caller */ }
  return { status: result.status, json, stdout: result.stdout, stderr: result.stderr };
}

export function pfCalls(f) {
  try { return readFileSync(join(f.root, 'pf-calls.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
}

/** An independent reader of the package (gunzip + tar): members in order with their header facts and bytes. */
export function readPackage(path) {
  const tar = gunzipSync(readFileSync(path));
  const members = [];
  let pax = null;
  let zero = 0;
  for (let off = 0; off < tar.length;) {
    const h = tar.subarray(off, off + 512);
    off += 512;
    if (h.every(b => b === 0)) { zero++; continue; }
    if (zero) throw new Error('data after an end block');
    const str = (o, l) => h.subarray(o, o + l).toString('utf8').replace(/\0.*$/s, '');
    const type = String.fromCharCode(h[156]);
    let size = parseInt(str(124, 12), 8);
    const data = () => tar.subarray(off, off + size);
    if (type === 'x') {
      pax = {};
      const text = data().toString('utf8');
      for (const m of text.matchAll(/(\d+) ([^=]+)=([^\n]*)\n/g)) pax[m[2]] = m[3];
      off += size + ((512 - (size % 512)) % 512);
      continue;
    }
    if (type !== '0') throw new Error(`typeflag ${type}`);
    if (pax?.size) size = Number(pax.size);
    const path = pax?.path ?? str(0, 100);
    members.push({ path, size, mode: parseInt(str(100, 8), 8), magic: h.subarray(257, 263).toString('latin1'), data: Buffer.from(data()) });
    pax = null;
    off += size + ((512 - (size % 512)) % 512);
  }
  return { members, tar, endBlocks: zero };
}

/** A JSON-Schema checker for the keywords manifest.schema.json uses; answers the list of violations. */
export function schemaErrors(schema, value, root = schema, at = '$') {
  if (schema.$ref) return schemaErrors(root.$defs[schema.$ref.replace('#/$defs/', '')], value, root, at);
  const errors = [];
  const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  if (schema.type) {
    const types = [].concat(schema.type);
    const t = typeOf(value);
    if (!types.includes(t) && !(t === 'integer' && types.includes('number'))) return [`${at}: type ${t} not in ${types}`];
  }
  if ('const' in schema && value !== schema.const) errors.push(`${at}: not ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} not in enum`);
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern, 'u').test(value)) errors.push(`${at}: ${JSON.stringify(value)} fails ${schema.pattern}`);
    if (schema.minLength && value.length < schema.minLength) errors.push(`${at}: too short`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: below minimum`);
  if (Array.isArray(value)) {
    if (schema.minItems && value.length < schema.minItems) errors.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.items) value.forEach((item, i) => errors.push(...schemaErrors(schema.items, item, root, `${at}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) if (!(key in value)) errors.push(`${at}: missing ${key}`);
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties?.[key]) errors.push(...schemaErrors(schema.properties[key], item, root, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unexpected ${key}`);
    }
  }
  return errors;
}
