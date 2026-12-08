// A fake pf for import-v02.mjs tests: records every call (argv + stdin) to FAKE_PF_LOG and keeps an AIHub-like state
// in FAKE_PF_STATE (JSON). It answers the verbs the importer uses with the shapes of the real pf (G HEAD) and of the
// frozen MIG-G1/MIG-G2 interfaces, and enforces the AIHub rules that shape the import:
//   - `file create` refuses an `after` blocker without a bundle (BLOCKER_NOT_EXECUTABLE) and a parent that is a child;
//   - `remember --idempotency-key` answers the original record, MEM-404 once it is redacted (MIG-G2 §2);
// Fault injection: state.crash = {verb, at}: the at-th call of verb does its work, then exits 137 without output (a kill
// after AIHub committed); state.refuse = {verb, at, code}: the at-th call refuses before doing anything.
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const stateFile = process.env.FAKE_PF_STATE;
const logFile = process.env.FAKE_PF_LOG;
const argv = process.argv.slice(2);
const stdin = argv.includes('-') || argv.includes('--stdin') ? readFileSync(0, 'utf8') : '';
appendFileSync(logFile, `${JSON.stringify({ argv, stdin: stdin || undefined })}\n`);
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const save = () => writeFileSync(stateFile, JSON.stringify(state, null, 2));
const id = prefix => prefix + randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 12);
const out = value => { process.stdout.write(`${JSON.stringify(value)}\n`); };
const fail = (code, detail, extra) => { process.stderr.write(`${JSON.stringify({ code, detail, ...(extra ? { extra } : {}) })}\n`); process.exit(1); };
const now = () => new Date().toISOString();

let rest = [...argv];
let json = false;
let profile = null;
while (rest[0]?.startsWith('--')) {
  if (rest[0] === '--json') { json = true; rest.shift(); } else if (rest[0] === '--profile') { profile = rest[1]; rest = rest.slice(2); } else break;
}
const verb = rest[0] === 'file' || rest[0] === 'memory' || rest[0] === 'cell' || rest[0] === 'config' || rest[0] === 'projects' || rest[0] === 'workflows'
  || rest[0] === 'ops' ? `${rest[0]} ${rest[1]}` : rest[0];
state.calls ??= {};
state.calls[verb] = (state.calls[verb] ?? 0) + 1;
const nth = state.calls[verb];
if (state.refuse?.verb === verb && state.refuse.at === nth) { save(); fail(state.refuse.code ?? 'CORE-500', 'injected refusal'); }
const crashAfter = () => { if (state.crash?.verb === verb && state.crash.at === nth) { save(); process.exit(137); } };

function flags(list) {
  const f = { _: [] };
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.startsWith('--')) {
      const name = a.slice(2);
      const value = list[i + 1];
      if (value === undefined || value.startsWith('--')) { f[name] = true; continue; }
      if (name === 'attr' || name === 'tags-repeat') (f[name] ??= []).push(value);
      else f[name] = value;
      i++;
    } else f._.push(a);
  }
  return f;
}

const wiView = wi => ({ ...wi, comments: state.comments.filter(c => c.work_item_id === wi.id) });
const findWi = ref => state.workItems.find(w => w.id === ref || w.slug === ref);

async function main() {
  if (rest[0] === 'aihub') fail('TEST-400', 'the importer must not run pf aihub (no database in the package)');
  if (!json) fail('TEST-400', 'the importer must call pf with --json');
  const f = flags(rest.slice(verb.split(' ').length));
  switch (verb) {
    case 'cell list': return out({ profiles: state.cells });
    case 'config list': {
      const map = state.mappings[profile] ?? {};
      return out({ items: Object.entries(map).map(([path, projects]) => ({ section: true, key: `[workspace."${path}"]`, value: projects })), file: { exists: true, sha256: '0'.repeat(64) } });
    }
    case 'whoami': return out({ id: state.me, display_name: 'Me', user_type: 'human', role: 'admin' });
    case 'ops status': {
      // a Cell's daemon names the machine id it heartbeats with (unset in the Cell file: the hostname default + -<profile>)
      const cell = state.cells.find(c => c.profile === profile);
      if (!cell) fail('DAEMON-404', `no Cell ${profile}`);
      return out({ machine_id: cell.machine_id ?? `m-newhost-${profile}`, jobs: [] });
    }
    case 'projects get': {
      const p = state.projects[f._[0]];
      if (!p) fail('CORE-404', `project ${f._[0]}`);
      return out({ name: f._[0], repos: p.repos });
    }
    case 'workflows show': {
      const steps = state.lanes[f._[0]];
      if (!steps) fail('DAEMON-404', `lane ${f._[0]} not found`);
      return out({ ok: true, name: f._[0], steps: steps.map((s, index) => ({ id: s, index })) });
    }
    case 'file create': {
      const body = JSON.parse(stdin);
      if (!state.projects[body.project]) fail('CORE-404', `project ${body.project}`);
      for (const ref of body.after ?? []) {
        const blocker = findWi(ref);
        if (!blocker) fail('CORE-404', `work item ${ref}`);
        if (!blocker.bundle_name) fail('CORE-400', `blocker ${ref} must be an execution ticket`, { reason: 'BLOCKER_NOT_EXECUTABLE' });
      }
      if (body.parent_id) {
        const parent = findWi(body.parent_id);
        if (!parent) fail('CORE-400', 'parent', { reason: 'PARENT_NOT_FOUND' });
        if (parent.parent_id) fail('CORE-400', 'nest one level', { reason: 'PARENT_DEPTH' });
      }
      for (const r of body.repo_inventory ?? []) if (!state.projects[body.project].repos.some(p => p.name === r.name)) fail('CORE-400', `repo ${r.name}`);
      state.seq[body.project] = (state.seq[body.project] ?? 0) + 1;
      const wi = { id: id('wi_'), slug: `${body.project}#${state.seq[body.project]}`, project: body.project, goal: body.goal, content: body.content ?? null,
        parent_id: body.parent_id ?? null, status: body.bundle_name ? 'ready' : 'draft', priority: body.priority ?? 'normal', milestone: body.milestone ?? null, labels: body.labels ?? [],
        attrs: body.attrs ?? {}, reporter: state.me, assignee: null, bundle_name: body.bundle_name ?? null, repo_inventory: body.repo_inventory ?? null,
        session_fingerprint: null, created_at: now(), updated_at: now() };
      state.workItems.push(wi);
      save();
      crashAfter();
      return out(wiView(wi));
    }
    case 'file show': {
      const wi = findWi(f._[0]);
      if (!wi) fail('CORE-404', `work item ${f._[0]}`);
      return out(wiView(wi));
    }
    case 'file edit': {
      const wi = findWi(f._[0]);
      if (!wi) fail('CORE-404', `work item ${f._[0]}`);
      if (f.content === '-') wi.content = stdin;
      wi.updated_at = now();
      save();
      crashAfter();
      return out(wiView(wi));
    }
    case 'file comment': {
      const wi = findWi(f._[0]);
      if (!wi) fail('CORE-404', `work item ${f._[0]}`);
      if (f['reply-to'] && !state.comments.some(c => c.id === f['reply-to'] && c.work_item_id === wi.id)) fail('CORE-400', 'reply_to must name a comment on the same work item');
      const comment = { id: id('wic_'), work_item_id: wi.id, author: state.me, body: f.body === '-' ? stdin : f.body, reply_to: f['reply-to'] ?? null, created_at: now() };
      state.comments.push(comment);
      save();
      crashAfter();
      return out(comment);
    }
    case 'queue': {
      let items = state.workItems.filter(w => !f.project || w.project === f.project);
      if (f.status) items = items.filter(w => w.status === f.status);
      for (const a of f.attr ?? []) {
        const [path, value] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)];
        items = items.filter(w => path.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), w.attrs) === value);
      }
      if (f.summary) items = items.map(({ id: wid, slug, goal, status, bundle_name, session_fingerprint, parent_id }) => ({ id: wid, slug, goal, status, bundle_name, parent_id, ...(session_fingerprint ? { session_fingerprint } : {}) }));
      // pages as the real pf and AIHub do: --limit 1..200 (pf refuses anything else, nothing sent), else AIHub's default
      // page of 500; --after continues one project's list; next_cursor is "" on the last page
      let size = 500;
      if (f.limit !== undefined) {
        size = Number(f.limit);
        if (!Number.isInteger(size) || size < 1 || size > 200) fail('', 'queue: --limit must be 1..200');
      }
      const from = f.after ? Number(f.after) : 0;
      const page = items.slice(from, from + size);
      return out({ items: page, next_cursor: from + size < items.length ? String(from + size) : '' });
    }
    case 'cancel': {
      const wi = findWi(rest[1]);
      if (!wi) fail('CORE-404', `work item ${rest[1]}`);
      if (wi.status === 'running') fail('CORE-409', 'running');
      wi.status = 'canceled';
      save();
      return out(wiView(wi));
    }
    case 'remember': {
      const memFlags = flags(rest.slice(1));
      for (const r of memFlags.related ? String(memFlags.related).split(',') : []) {
        if (!r.startsWith('mem_')) { process.stderr.write(`pf: remember: --related takes comma-separated memory ids (mem_…); got "${r}"\n`); process.exit(1); }
      }
      const key = memFlags['idempotency-key'];
      if (key) {
        const existing = state.memories.find(m => m.idempotency_key === key);
        if (existing) {
          if (existing.owner_user_id !== state.me || existing.project !== memFlags.project) fail('MEM-409', 'idempotency_key belongs to another owner or project', { reason: 'IDEMPOTENCY_KEY_REUSED' });
          if (existing.status !== 'active') fail('MEM-404', `memory ${existing.id}`);
          crashAfter();
          return out(existing);
        }
      }
      if (!state.projects[memFlags.project]) fail('CORE-404', `project ${memFlags.project}`);
      const memory = { id: id('mem_'), project: memFlags.project, owner_user_id: state.me, type: memFlags.type, title: memFlags.title ?? null,
        visibility: memFlags.visibility ?? 'project', tags: memFlags.tags ? String(memFlags.tags).split(',') : [], related: memFlags.related ? String(memFlags.related).split(',') : [],
        work_item_id: memFlags['work-item'] ?? null, idempotency_key: key ?? null, status: 'active', content: stdin, created_at: now() };
      state.memories.push(memory);
      save();
      crashAfter();
      const { idempotency_key, ...shown } = memory;
      return out(shown);
    }
    case 'memory show': {
      const m = state.memories.find(x => x.id === f._[0]);
      if (!m || m.status !== 'active') fail('MEM-404', `memory ${f._[0]}`);
      const { idempotency_key, ...shown } = m;
      return out(shown);
    }
    case 'memory redact': {
      const m = state.memories.find(x => x.id === f._[0]);
      if (!m || m.status !== 'active') fail('MEM-404', `memory ${f._[0]}`);
      m.status = 'redacted';
      save();
      return out({ id: m.id, status: 'redacted' });
    }
    case 'submit': {
      // MIG-G1 `pf submit <id> --adopt-capsule <bundle>`; state.submit.mode picks the outcome:
      //   ok (default) | race (auto-pull claimed first: chain adopted, the CLI's claim answers DAEMON-409)
      //   elsewhere (DAEMON-409, and another machine holds it) | unfit | chain | damaged
      //   blocked (claim accepted, then the adoption fails at claim: W' parked, a submit_rejected event)
      //   slow (claim accepted, the adoption shows only after `reveal` watch calls) | queued (accepted, queued here)
      const sf = flags(rest.slice(1));
      const wi = findWi(sf._[0]);
      if (!wi) fail('CORE-404', `work item ${sf._[0]}`);
      // G1 step 2: W' must still be in preparation and unknown to this daemon
      if (!['draft', 'needs_owner', 'ready'].includes(wi.status) || wi.daemon) fail('DAEMON-409', `${wi.slug} is not in preparation`, { reason: 'ADOPT_NOT_IN_PREPARATION' });
      const mode = state.submit?.mode ?? 'ok';
      const { spawnSync } = await import('node:child_process');
      const { mkdtempSync, rmSync } = await import('node:fs');
      const tmp = mkdtempSync(join(process.env.FAKE_PF_TMP ?? '/tmp', 'fake-adopt-'));
      const clone = spawnSync('git', ['clone', '--quiet', '--bare', sf['adopt-capsule'], join(tmp, 'c')]);
      if (clone.status !== 0) { rmSync(tmp, { recursive: true, force: true }); fail('DAEMON-400', 'git bundle verify failed'); }
      const show = path => JSON.parse(spawnSync('git', ['-C', join(tmp, 'c'), 'show', `main:${path}`], { encoding: 'utf8' }).stdout || 'null');
      const capsule = show('capsule.json');
      const execution = show('runtime-state/execution.json');
      rmSync(tmp, { recursive: true, force: true });
      if (mode === 'damaged') fail('DAEMON-400', 'bad capsule.json');
      if (mode === 'unfit') fail('DAEMON-409', `lane ${capsule.bundle_name} cannot resume this chain`, { reason: 'ADOPT_LANE_UNFIT', lane: capsule.bundle_name, missing_steps: ['x'] });
      wi.bundle_name = capsule.bundle_name;
      if (mode === 'chain') { wi.status = 'parked'; save(); fail('DAEMON-409', 'the chain already has history', { reason: 'ADOPT_CHAIN_NOT_EMPTY' }); }
      if (mode === 'queued') {
        wi.daemon = { queued: true, events: [] };
        save();
        return out({ accepted: true, work_item_id: wi.id, state: 'queued', reason: 'slots full', adopt: { lane: capsule.bundle_name, current_step: execution.current_step } });
      }
      if (mode === 'blocked') {
        wi.status = 'parked';
        wi.daemon = { job: null, events: [{ at: now(), kind: 'submit_rejected', work_item: wi.id,
          body: { error: 'adopt: publishing the adopted chain failed: Author identity unknown', code: 'GIT-500' } }] };
        save();
        return out({ accepted: true, work_item_id: wi.id, state: 'claimed', machine_id: 'm-1', adopt: { lane: capsule.bundle_name, current_step: execution.current_step } });
      }
      wi.status = 'running';
      wi.session_fingerprint = 'fp-adopt';
      if (mode === 'slow') {
        wi.daemon = { job: { status: 'running' }, events: [], reveal: state.submit.reveal ?? 2,
          later: { execution: { workflow_status: 'running', current_step: execution.current_step, steps: execution.steps },
            events: [{ at: now(), kind: 'capsule_adopted', work_item: wi.id, body: { source_work_item: capsule.work_item_id } }] } };
        save();
        return out({ accepted: true, work_item_id: wi.id, state: 'claimed', machine_id: 'm-1', adopt: { lane: capsule.bundle_name, current_step: execution.current_step } });
      }
      if (mode !== 'elsewhere') {
        wi.daemon = { job: { status: 'running' }, execution: { workflow_status: 'running', current_step: execution.current_step, steps: execution.steps },
          events: [{ at: now(), kind: 'capsule_adopted', work_item: wi.id, body: { source_work_item: capsule.work_item_id } }] };
      }
      save();
      if (mode === 'race' || mode === 'elsewhere') fail('DAEMON-409', 'work item is already active on this daemon');
      const steps = Object.entries(execution.steps).filter(([, s]) => s.status === 'done').map(([k]) => k);
      return out({ accepted: true, work_item_id: wi.id, state: 'claimed', machine_id: 'm-1', capsule_path: '/ws/capsules/x',
        adopt: { work_item_id: wi.id, source_work_item: capsule.work_item_id, lane: capsule.bundle_name, head: '0'.repeat(40),
          current_step: execution.current_step, workflow_status: 'running', steps_done: steps, task_refs: [], wip_refs: [], lane_bound: true } });
    }
    case 'watch': {
      const wi = findWi(rest[1]);
      const snap = { work_item: rest[1], known: false, events: [] };
      if (wi?.daemon?.later && --wi.daemon.reveal <= 0) { Object.assign(wi.daemon, wi.daemon.later); delete wi.daemon.later; }
      if (wi?.daemon) Object.assign(snap, { known: true, slug: wi.slug, job: wi.daemon.job ?? undefined, queued: wi.daemon.queued ?? undefined,
        execution: wi.daemon.execution, events: wi.daemon.events });
      if (wi && !wi.daemon?.job) snap.hub_status = wi.status;
      save();
      return out(snap);
    }
    default:
      fail('TEST-400', `the fake pf does not know ${verb}`);
  }
}

await main();
