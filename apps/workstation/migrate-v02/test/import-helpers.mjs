// Fixtures for import-v02.mjs tests: v0.2.4-shaped AIHub records (the v0.2.4 rows of work_items, wi_comments,
// wi_dependencies, wi_events, memories, conversations, messages as JSON), packages written to MIG-EXP §1 (one gzip member around
// a ustar tar, manifest first, entries in order), a workspace with import.json and the V-SESS token file, the fake pf,
// and a fake host session interface (MIG-VSESS §2).
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const sha = data => createHash('sha256').update(data).digest('hex');
// The script runs from a private copy next to a fixed stub export-v02.mjs: the importer accepts the exporter shipped
// beside it, and the real export-v02.mjs belongs to another lane (its bytes, hence its sha, change independently).
const kit = mkdtempSync(join(tmpdir(), 'import-v02-kit-'));
process.on('exit', () => spawnSync('rm', ['-rf', kit]));
export const script = join(kit, 'import-v02.mjs');
// IMPORT_V02_SOURCE: run another copy of the script (mutation checks of these tests)
writeFileSync(script, readFileSync(process.env.IMPORT_V02_SOURCE || join(here, '..', 'import-v02.mjs')));
const stubExporter = Buffer.from('// stub export-v02.mjs for import-v02 tests\n');
writeFileSync(join(kit, 'export-v02.mjs'), stubExporter);
export const exporterSha = () => sha(stubExporter);

// ---------------------------------------------------------------------------------------------------------------
// tar writer (ustar, pax `path` for long names) — the exporter's subset, plus knobs to break it

function header({ name, size, mode = 0o644, type = '0', linkname = '' }) {
  const block = Buffer.alloc(512);
  const put = (text, offset, length) => block.write(text, offset, Math.min(Buffer.byteLength(text), length), 'utf8');
  const octal = (value, offset, length) => put(value.toString(8).padStart(length - 1, '0'), offset, length - 1);
  put(name, 0, 100);
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(1_700_000_000, 136, 12);
  block.fill(32, 148, 156);
  put(type, 156, 1);
  put(linkname, 157, 100);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const byte of block) sum += byte;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return block;
}

const pad = size => Buffer.alloc((512 - (size % 512)) % 512);

function member({ path, data, mode = 0o644, type = '0', linkname = '' }) {
  const parts = [];
  let name = path;
  if (Buffer.byteLength(path) > 100 || /[^\x20-\x7e]/.test(path)) {
    const record = (length => `${length} path=${path}\n`);
    let length = Buffer.byteLength(record(0));
    while (Buffer.byteLength(record(length)) !== length) length = Buffer.byteLength(record(length));
    const pax = Buffer.from(record(length));
    parts.push(header({ name: 'PaxHeader', size: pax.length, type: 'x' }), pax, pad(pax.length));
    name = path.slice(-100);
  }
  parts.push(header({ name, size: data.length, mode, type, linkname }), data, pad(data.length));
  return Buffer.concat(parts);
}

/**
 * A package: `files` = [{path, data, kind, mode?}] in order; `manifest` overrides top-level manifest fields; `tamper`
 * edits the member list before it is written (to make bad packages). Answers {path, sha256, manifest}.
 */
export function writePackage(dir, { mode = 'local', files = [], manifest: extra = {}, tamper, gzip = true, name = 'pkg.tar.gz' } = {}) {
  const entries = files.map(f => ({ path: f.path, size: f.data.length, sha256: sha(f.data), kind: f.kind }));
  const manifest = {
    format: 'pf-v02-export/1',
    exportId: randomBytes(8).toString('hex'),
    createdAt: '2026-12-01T00:00:00Z',
    exporter: { name: 'export-v02.mjs', version: '1.0.0', sha256: exporterSha(), node: 'v24.22.2' },
    source: { mode, project: mode === 'local' ? 'workstation' : 'teamproj', server: mode === 'local' ? 'http://127.0.0.1:8420' : 'https://hub.example.com:38421',
      serverHost: mode === 'local' ? '127.0.0.1' : 'hub.example.com', pfVersion: '0.2.4', workspace: '/workspace', home: '/root', environment: 'v0.2-workstation',
      versions: { image: '0.2.4', imageBaseLevel: null, imageStage0: null, imagePlatform: null, components: '0.2.4', bundle: null } },
    totals: { entries: entries.length, bytes: entries.reduce((s, e) => s + e.size, 0) },
    entries,
    db: null,
    records: null,
    externalWorkItems: mode === 'local' ? null : { hubQueried: false, items: [] },
    capsules: [], sessions: [], repos: [], files: { count: 0, bytes: 0 }, scratch: { offered: [], selected: [] },
    selection: { categories: mode === 'local'
      ? { sessions: true, files: true, repos: true, workItems: true, memories: true, messages: true, capsules: true }
      : { sessions: true, files: true, repos: true, workItems: null, memories: null, messages: null, capsules: null } },
    excluded: [],
    ...extra,
  };
  let members = [{ path: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) }, ...files.map(f => ({ path: f.path, data: f.data, mode: f.mode }))];
  if (tamper) members = tamper(members);
  const tar = Buffer.concat([...members.map(member), Buffer.alloc(1024)]);
  const bytes = gzip ? gzipSync(tar) : tar;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return { path, sha256: sha(bytes), manifest };
}

// ---------------------------------------------------------------------------------------------------------------
// v0.2.4 AIHub data as the package's JSON records (MIG-EXP increment 3, `pf-v02-records/1`): one JSON object per line,
// the v0.2.4 row of its table with JSON columns as values and the project by name, the fields in the interface's order.

const T = (n) => `2026-11-${String(n).padStart(2, '0')}T10:00:00Z`;
export const RECORDS_FORMAT = 'pf-v02-records/1';
// records/schema.json's field lists (MIG-EXP increment 4 Δ1): name, type, nullable, in record key order
const F = (name, type, nullable = false) => ({ name, type, nullable, meaning: name });
export const RECORD_FIELDS = {
  projects: [F('id', 'string'), F('name', 'string'), F('status', 'string'), F('repos', 'json')],
  users: [F('id', 'string'), F('display_name', 'string'), F('kind', 'string')],
  workItems: [F('id', 'string'), F('project', 'string'), F('seq', 'integer'), F('goal', 'string'), F('content', 'string', true), F('parent_id', 'string', true),
    F('status', 'string'), F('priority', 'string'), F('milestone', 'string', true), F('labels', 'json'), F('attrs', 'json'), F('reporter', 'string'),
    F('assignee', 'string', true), F('waiting_on', 'string', true), F('bundle_name', 'string', true), F('repo_inventory', 'json', true), F('step', 'string', true),
    F('created_at', 'string'), F('updated_at', 'string'), F('closed_at', 'string', true)],
  dependencies: [F('blocking_wi_id', 'string'), F('blocked_wi_id', 'string'), F('kind', 'string'), F('created_at', 'string')],
  comments: [F('seq', 'integer'), F('id', 'string'), F('work_item_id', 'string'), F('author', 'string'), F('body', 'string'), F('reply_to', 'string', true), F('created_at', 'string')],
  events: [F('id', 'integer'), F('work_item_id', 'string'), F('created_at', 'string'), F('actor', 'string', true), F('event_type', 'string'), F('payload', 'json')],
  notes: [F('id', 'string'), F('work_item_id', 'string'), F('kind', 'string'), F('title', 'string'), F('body', 'string'), F('evidence', 'string'),
    F('step', 'string'), F('round', 'integer'), F('spawn', 'integer'), F('machine_id', 'string'), F('noted_at', 'string'), F('created_at', 'string'),
    F('state', 'string'), F('mark_reason', 'string', true), F('marked_at', 'string', true), F('resolution_reason', 'string', true),
    F('resolved_by', 'string', true), F('resolved_at', 'string', true), F('resolved_basis', 'string', true), F('followup_wi_id', 'string', true),
    F('defer_milestone', 'string', true), F('defer_wi_id', 'string', true)],
  memories: [F('id', 'string'), F('project', 'string'), F('owner_user_id', 'string'), F('work_item_id', 'string', true), F('type', 'string'), F('title', 'string', true),
    F('visibility', 'string'), F('tags', 'json'), F('related', 'json'), F('content', 'string', true), F('content_sha', 'string'), F('writer_kind', 'string', true),
    F('writer_details', 'json', true), F('created_at', 'string'), F('updated_at', 'string')],
  conversations: [F('id', 'string'), F('kind', 'string'), F('name', 'string', true), F('created_at', 'string'), F('members', 'string[]')],
  messages: [F('seq', 'integer'), F('id', 'string'), F('conversation_id', 'string'), F('sender_id', 'string'), F('text', 'string'), F('about_wi', 'string', true),
    F('reply_to', 'string', true), F('created_at', 'string')],
};
const jsonl = rows => Buffer.from(rows.map(row => `${JSON.stringify(row)}\n`).join(''));

/**
 * The package files and the manifest `records` block for SPEC ({workItems, comments, deps, events, memories,
 * conversations, projectRepos}); `only` limits the record files to some categories (as the export's selection does).
 */
export function makeRecords(spec = {}, { only } = {}) {
  const project = id => (id ?? 'prj_ws') === 'prj_ws' ? 'workstation' : 'other';
  const projects = [{ id: 'prj_ws', name: 'workstation', status: 'active', repos: spec.projectRepos ?? [] }, { id: 'prj_other', name: 'other', status: 'active', repos: [] }];
  const users = spec.users ?? [{ id: 'usr_ws', display_name: 'workstation', kind: 'human' }, { id: 'usr_bob', display_name: 'Bob', kind: 'human' }];
  const workItems = (spec.workItems ?? []).map(wi => ({
    id: wi.id, project: project(wi.project), seq: wi.seq, goal: wi.goal, content: wi.content ?? null, parent_id: wi.parent ?? null,
    status: wi.status, priority: wi.priority ?? 'normal', milestone: wi.milestone ?? null, labels: wi.labels ?? [], attrs: wi.attrs ?? {},
    reporter: wi.reporter ?? 'usr_ws', assignee: null, waiting_on: null, bundle_name: wi.lane ?? null, repo_inventory: wi.repos ? wi.repos.map(name => ({ name })) : null,
    step: wi.step ?? null, created_at: T(wi.seq), updated_at: T(wi.seq + 1), closed_at: ['wrapped', 'failed', 'canceled'].includes(wi.status) ? T(wi.seq + 2) : null }));
  const dependencies = (spec.deps ?? []).map(([blocking, blocked]) => ({ blocking_wi_id: blocking, blocked_wi_id: blocked, kind: 'blocks', created_at: T(3) }));
  const comments = (spec.comments ?? []).map((c, i) => ({ seq: i + 1, id: c.id, work_item_id: c.wi, author: c.author ?? 'usr_ws', body: c.body, reply_to: c.reply ?? null, created_at: T(4) }));
  const events = (spec.events ?? []).map((e, i) => ({ id: i + 1, work_item_id: e.wi, created_at: T(5), actor: 'usr_ws', event_type: e.type, payload: e.payload ?? {} }));
  // memories: only active ones are exported; the stored document keeps its frontmatter, as in v0.2.4's content column
  const memories = (spec.memories ?? []).filter(m => (m.status ?? 'active') === 'active').map(m => ({
    id: m.id, project: project(m.project), owner_user_id: 'usr_ws', work_item_id: m.wi ?? null, type: m.type ?? 'fact.note', title: m.title ?? null,
    visibility: m.visibility ?? 'project', tags: m.tags ?? [], related: m.related ?? [],
    content: `---\nid: ${m.id}\ntype: ${m.type ?? 'fact.note'}\nowner_user_id: usr_ws\nvisibility: project\n---\n${m.body}`,
    content_sha: '0'.repeat(64), writer_kind: null, writer_details: null, created_at: m.created ?? T(6), updated_at: T(7) }));
  const conversations = (spec.conversations ?? []).map(c => ({ id: c.id, kind: c.name ? 'group' : 'direct', name: c.name ?? null, created_at: T(8), members: ['usr_ws', 'usr_bob'] }));
  const messages = (spec.conversations ?? []).flatMap(c => c.messages.map((text, i) => ({ seq: i + 1, id: `msg_${c.id}${i}`, conversation_id: c.id,
    sender_id: i % 2 ? 'usr_bob' : 'usr_ws', text, about_wi: null, reply_to: null, created_at: T(9) })));
  // run notes only when the spec names them: a v0.2 package has none (its AIHub predates them)
  const notes = spec.notes?.map((n, i) => ({ id: n.id, work_item_id: n.wi, kind: n.kind ?? 'decision', title: n.title, body: n.body ?? '',
    evidence: n.evidence ?? '', step: n.step ?? 'build', round: n.round ?? 1, spawn: 1, machine_id: 'm-old', noted_at: T(10 + i), created_at: T(10 + i),
    state: n.state ?? 'open', mark_reason: n.mark ?? null, marked_at: n.mark ? T(20) : null, resolution_reason: n.resolution ?? null,
    resolved_by: n.resolution ? 'usr_bob' : null, resolved_at: n.resolution ? T(21) : null, resolved_basis: n.resolution ? 'reporter' : null,
    followup_wi_id: n.followup ?? null, defer_milestone: n.milestone ?? null, defer_wi_id: null }));
  const tables = { projects, users, workItems, dependencies, comments, events, ...(notes ? { notes } : {}), memories, conversations, messages };
  spec.edit?.(tables);
  const category = { projects: 'any', users: 'any', workItems: 'workItems', dependencies: 'workItems', comments: 'workItems', events: 'workItems', notes: 'workItems', memories: 'memories', conversations: 'messages', messages: 'messages' };
  const names = Object.keys(tables).filter(name => !only || only.includes(category[name]) || category[name] === 'any');
  const file = name => `records/${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}.jsonl`;
  const schema = { format: RECORDS_FORMAT, files: Object.fromEntries(names.map(name => [name, { fields: RECORD_FIELDS[name] }])),
    source: { environment: 'v0.2-workstation', tables: { work_items: 'CREATE TABLE work_items (…)', memories: 'CREATE TABLE memories (…)' },
      schemaVersions: { probed: { 'v0.2.1': true, 'v0.2.3': true, 'v0.2.4': true, 'v0.3.0': false }, recorded: null } } };
  spec.editSchema?.(schema);
  return {
    files: [...names.map(name => ({ path: file(name), data: jsonl(tables[name]), kind: 'records' })),
      { path: 'records/schema.json', data: Buffer.from(JSON.stringify(schema)), kind: 'records' }],
    records: { format: spec.recordsFormat ?? RECORDS_FORMAT, files: { ...Object.fromEntries(names.map(name => [name, file(name)])), schema: 'records/schema.json' },
      counts: { ...Object.fromEntries(names.map(name => [name, tables[name].length])), ...spec.counts } },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// git bundles

export function git(cwd, ...args) {
  const run = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`git ${args.join(' ')}: ${run.stderr}`);
  return run.stdout;
}

/** A capsule chain bundle: refs/heads/main with capsule.json and runtime-state/execution.json. */
export function capsuleBundle(root, { wi, lane, current, steps, repos = {} }) {
  const dir = mkdtempSync(join(root, 'chain-'));
  git(dir, 'init', '--quiet');
  writeFileSync(join(dir, 'capsule.json'), JSON.stringify({ work_item_id: wi, capsule_id: `cap_${wi}`, project: 'workstation', bundle_name: lane, repos, created_at: T(2) }));
  mkdirSync(join(dir, 'runtime-state'));
  writeFileSync(join(dir, 'runtime-state', 'execution.json'), JSON.stringify({ work_item_id: wi, current_step: current, workflow_status: 'running',
    steps: Object.fromEntries(steps.map(([id, status]) => [id, { status }])) }));
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'chain');
  const out = join(root, `${wi}.bundle`);
  git(dir, 'bundle', 'create', '--quiet', out, '--all');
  return readFileSync(out);
}

/** A repo bundle with one commit (README) on main. */
export function repoBundle(root, name) {
  const dir = mkdtempSync(join(root, `repo-${name}-`));
  git(dir, 'init', '--quiet');
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '--quiet', '-m', 'init');
  const out = join(root, `${name}.repo.bundle`);
  git(dir, 'bundle', 'create', '--quiet', out, '--all');
  return readFileSync(out);
}

// ---------------------------------------------------------------------------------------------------------------
// workspace, import.json, token, fake pf

export function pfState(ws, extra = {}) {
  return {
    me: 'usr_me',
    cells: [{ profile: 'default', state: 'serving', server: 'http://127.0.0.1:8420', workspaces: [ws] }],
    mappings: { default: { [ws]: 'proj' } },
    projects: { proj: { repos: [{ name: 'demo-src' }] }, teamproj: { repos: [] } },
    lanes: { develop: ['build', 'review', 'verification', 'publish'] },
    workItems: [], comments: [], memories: [], seq: {},
    ...extra,
  };
}

/**
 * A fresh scene: <root>/workspace/ws (the workspace), <root>/state (the station state), the package under
 * <ws>/v02-import/<pkg8>/package/, import.json and the token file. Answers paths, env and readers.
 */
export function scene(t, pkgOptions = {}, { pfExtra, token: tokenExtra, prepare } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'import-v02-'));
  t?.after?.(() => spawnSync('rm', ['-rf', root]));
  const ws = join(root, 'workspace', 'ws');
  mkdirSync(ws, { recursive: true });
  prepare?.(ws, root);
  const state = join(root, 'state');
  const stage = join(root, 'stage');
  const pkg = writePackage(stage, typeof pkgOptions === 'function' ? pkgOptions(root) : pkgOptions);
  const pkg8 = pkg.sha256.slice(0, 8);
  const dir = `v02-import/${pkg8}`;
  mkdirSync(join(ws, dir, 'package'), { recursive: true });
  writeFileSync(join(ws, dir, 'package', 'pkg.tar.gz'), readFileSync(pkg.path));
  const tokenFile = join(state, 'imports', pkg.sha256, 'token');
  mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
  const importJson = join(ws, dir, 'import.json');
  writeFileSync(importJson, JSON.stringify({ format: 'pf-v02-import/1', importId: pkg.sha256, createdAt: '2026-12-03T10:00:00.000Z',
    workspace: { path: ws, name: 'ws' }, bindings: [{ profile: 'default', project: 'proj' }], dir,
    package: { path: `${dir}/package/pkg.tar.gz`, name: 'pkg.tar.gz', size: readFileSync(pkg.path).length, sha256: pkg.sha256 }, token: tokenFile }, null, 2));
  const pfStateFile = join(root, 'pf-state.json');
  const pfLog = join(root, 'pf-log.jsonl');
  writeFileSync(pfStateFile, JSON.stringify(pfState(ws, pfExtra), null, 2));
  writeFileSync(pfLog, '');
  const wrapper = join(root, 'pf');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(here, 'import-fake-pf.mjs')}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  const env = { PATH: process.env.PATH, HOME: root, IMPORT_V02_PF: wrapper, FAKE_PF_STATE: pfStateFile, FAKE_PF_LOG: pfLog };
  return {
    root, ws, state, pkg, pkg8, dir, out: join(ws, dir), importJson, tokenFile, env, work: dirname(tokenFile),
    pf: () => JSON.parse(readFileSync(pfStateFile, 'utf8')),
    setPf: fn => { const s = JSON.parse(readFileSync(pfStateFile, 'utf8')); fn(s); writeFileSync(pfStateFile, JSON.stringify(s, null, 2)); },
    calls: () => readFileSync(pfLog, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    clearCalls: () => writeFileSync(pfLog, ''),
    writeToken: (url, host = 'localhost:4615') => writeFileSync(tokenFile, JSON.stringify({ version: 1, importId: pkg.sha256, token: 'T'.repeat(43), url, host, workspace: ws, expiresAt: Date.now() + 86400000, ...tokenExtra }), { mode: 0o600 }),
  };
}

/** Runs the script as the AI would: node import-v02.mjs <command> <import.json> […]. */
export function run(s, command, ...args) {
  const proc = spawnSync(process.execPath, [script, command, s.importJson, ...args], { env: s.env, encoding: 'utf8' });
  let out;
  try { out = JSON.parse(proc.stdout); } catch { out = { raw: proc.stdout, stderr: proc.stderr }; }
  return { code: proc.status, out, stderr: proc.stderr };
}

/** Async variant (the fake host runs in this process, so the child must not block the event loop). */
export function runAsync(s, command, ...args) {
  return new Promise(resolve => {
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(process.execPath, [script, command, s.importJson, ...args], { env: s.env });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', c => { stdout += c; });
      child.stderr.on('data', c => { stderr += c; });
      child.on('exit', code => {
        let out;
        try { out = JSON.parse(stdout); } catch { out = { raw: stdout, stderr }; }
        resolve({ code, out, stderr });
      });
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// fake host session interface (MIG-VSESS §2)

export async function fakeHost(t, s, { host = 'localhost:4615' } = {}) {
  const sessions = new Map();
  const requests = [];
  let revoked = false;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const send = (status, doc) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(doc)); };
      if (req.headers.host !== host) return send(403, { error: 'host' });
      if (revoked || req.headers.authorization !== `Bearer ${'T'.repeat(43)}`) return send(401, { ok: false, code: 'token-invalid', error: 'token' });
      if (req.headers.origin || req.headers.cookie) return send(400, { ok: false, code: 'invalid-request', error: 'no cookies' });
      const base = `/api/import-v02/${s.pkg.sha256}`;
      if (req.method === 'POST' && req.url === `${base}/sessions`) {
        const existing = [...sessions.values()].find(x => x.sourceKey === body.sourceKey && x.state !== 'missing');
        if (existing) return send(200, { ok: true, created: false, sessionId: existing.sessionId, harness: existing.harness, cwd: existing.cwd, messages: 1 });
        const lines = body.transcript.split('\n').filter(Boolean);
        const ok = lines.length && lines.every(l => { try { JSON.parse(l); return true; } catch { return false; } }) &&
          (body.harness !== 'pi' || JSON.parse(lines[0]).type === 'session');
        if (!ok) return send(422, { ok: false, outcome: 'refused', code: 'invalid-transcript', error: 'bad transcript' });
        const sessionId = `${randomBytes(4).toString('hex')}-0000-4000-8000-${randomBytes(6).toString('hex')}`;
        const record = { sourceKey: body.sourceKey, sessionId, harness: body.harness, cwd: body.cwd ?? s.ws, title: body.title, createdAt: body.createdAt, transcript: body.transcript, state: 'unchanged' };
        sessions.set(sessionId, record);
        return send(200, { ok: true, created: true, sessionId, harness: body.harness, cwd: record.cwd, messages: lines.length - 1 });
      }
      if (req.method === 'GET' && req.url === `${base}/sessions`) {
        return send(200, { ok: true, importId: s.pkg.sha256, workspace: s.ws, sessions: [...sessions.values()].map(({ transcript, ...rest }) => rest) });
      }
      const del = new RegExp(`^${base}/sessions/([^/]+)$`).exec(req.url);
      if (req.method === 'DELETE' && del) {
        const record = sessions.get(decodeURIComponent(del[1]));
        if (!record) return send(404, { ok: false, code: 'not-imported', error: 'not imported' });
        if (record.state === 'changed') return send(409, { ok: false, code: 'session-changed', error: 'changed' });
        if (record.state === 'running') return send(409, { ok: false, code: 'session-running', error: 'running' });
        sessions.delete(record.sessionId);
        return send(200, { ok: true, outcome: 'removed', sessionId: record.sessionId });
      }
      if (req.method === 'DELETE' && req.url === `${base}/token`) { revoked = true; return send(200, { ok: true, revoked: true }); }
      send(404, { ok: false, code: 'not-found', error: req.url });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t?.after?.(() => server.close());
  s.writeToken(`http://127.0.0.1:${server.address().port}`, host);
  return { sessions, requests, revoked: () => revoked, close: () => new Promise(resolve => server.close(resolve)) };
}
