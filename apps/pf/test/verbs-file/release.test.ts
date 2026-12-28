import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noIndex, runPf, scratch, fakeStation, type Answer, type Seen } from '../helpers.ts';

type WI = Record<string, unknown> & { id: string; slug: string; status: string };

function wi(over: Partial<WI> & { id: string }): WI {
  return {
    slug: 'polyforge#' + over.id.slice(3), seq: 1, project_id: 'prj', project: 'polyforge', goal: 'g', content: '', parent_id: null, status: 'draft',
    priority: 'normal', milestone: null, labels: null, attrs: {}, reporter: 'u', assignee: null, waiting_on: null, bundle_name: null, source: 'human',
    created_at: '2026-12-07T00:00:00Z', updated_at: '2026-12-07T00:00:00Z', closed_at: null, ...over,
  };
}

/** Keeps every write. */
function hubRoutes(items: WI[], writes: { method: string; path: string; body: unknown }[]): Record<string, Answer | ((s: Seen) => Answer)> {
  const json = (v: unknown, status = 200): Answer => ({ status, body: JSON.stringify(v) });
  const handle = (s: Seen): Answer => {
    if (s.path === '/profiles') return noIndex;
    const u = new URL('http://x' + s.path);
    const p = u.pathname.replace(/^\/aihub\/api\/v1/, '');
    if (s.method === 'GET' && p === '/work-items') {
      const q = u.searchParams;
      const out = items.filter((w) => (!q.get('status') || w.status === q.get('status')) && (!q.get('milestone') || w.milestone === q.get('milestone')) &&
        q.getAll('attr').every((a) => {
          const [path, value] = [a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)];
          let v: unknown = w.attrs;
          for (const k of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
          return v === value;
        }));
      return json({ items: out, next_cursor: '' });
    }
    if (s.method === 'GET' && p === '/notes') return json({ notes: [], tickets: [] });
    const m = /^\/work-items\/([^/]+)(\/.*)?$/.exec(p);
    if (m) {
      const ref = decodeURIComponent(m[1]!);
      const w = items.find((x) => x.id === ref || x.slug === ref);
      if (s.method === 'GET' && !m[2]) return w ? json(w) : json({ code: 'CORE-404', detail: 'work item ' + ref }, 404);
      writes.push({ method: s.method, path: p, body: s.body ? JSON.parse(s.body) : null });
      return json(w ?? wi({ id: 'wi_0' }));
    }
    if (s.method === 'POST' && p === '/work-items') {
      const b = JSON.parse(s.body);
      writes.push({ method: s.method, path: p, body: b });
      return json(wi({ id: 'wi_new', milestone: b.milestone ?? null }), 201);
    }
    return { status: 404, body: '404 page not found\n' };
  };
  return new Proxy({}, { get: () => handle }) as Record<string, (s: Seen) => Answer>;
}

const release = (status: string, content = '## 已定\n') => wi({ id: 'wi_1', status, milestone: 'v2', attrs: { release: { milestone: 'v2' } }, content });
const batch = wi({ id: 'wi_9', status: 'done', attrs: { integration_batch: { branch: 'main', result: 'green', closed_at: '2026-12-07T10:00:00Z', main: { app: 'a'.repeat(40) }, landings: [] } } });

test('file release check and confirm: the gate decides, the confirmation binds and readies in one write', { timeout: 30_000 }, async () => {
  const sc = await scratch();
  const writes: { method: string; path: string; body: unknown }[] = [];
  const items = [release('needs_owner'), wi({ id: 'wi_2', status: 'running', milestone: 'v2' }), batch];
  const st = await fakeStation(hubRoutes(items, writes));
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'release', 'check', 'wi_1'], env);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /^polyforge#1 \[needs_owner\] g\n\n检查于 /);
    assert.match(r.stdout, /\n- 不通过 1\. 里程碑的票全部到终态\n  - polyforge#2：running\n/);
    assert.match(r.stderr, /the release gate does not pass \(items 1\)/);
    r = await runPf(['file', 'release', 'confirm', 'wi_1'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /does not pass — nothing confirmed/);
    assert.deepEqual(writes, [], 'a failing gate writes nothing');
    items[1]!.status = 'done';
    r = await runPf(['file', 'release', 'confirm', 'wi_1'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^已确认发版：polyforge#1/);
    assert.deepEqual(writes, [{ method: 'PATCH', path: '/work-items/wi_1', body: { bundle_name: 'release', transition: { from: 'needs_owner', to: 'ready', note: '维护者确认发版' } } }]);
    // a ticket still a draft is not confirmed even when the gate would pass
    writes.length = 0;
    items[0] = release('draft');
    r = await runPf(['file', 'release', 'confirm', 'wi_1'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /is draft, not needs_owner/);
    assert.deepEqual(writes, []);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file release waive and plan: the waiver is sent as given, the plan lands in the content', { timeout: 30_000 }, async () => {
  const sc = await scratch();
  const writes: { method: string; path: string; body: unknown }[] = [];
  const st = await fakeStation(hubRoutes([release('draft', '## 范围\n\nx\n\n## 已定\n'), wi({ id: 'wi_5', status: 'ready' })], writes));
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    for (const bad of [['file', 'release', 'waive', 'wi_5'], ['file', 'release', 'waive', 'wi_5', '--reason', 'r'], ['file', 'release', 'plan', 'wi_1'],
      ['file', 'release', 'plan', 'wi_1', '--cutoff', 'tomorrow'], ['file', 'release', 'zap']]) {
      assert.equal((await runPf(bad, env)).code, 1, bad.join(' '));
    }
    assert.deepEqual(writes, []);
    let r = await runPf(['file', 'release', 'waive', 'wi_5', '--reason', 'flaky host', '--until', '2026-12-20T00:00:00Z'], env);
    assert.equal(r.code, 0, r.stderr);
    r = await runPf(['file', 'release', 'plan', 'wi_1', '--cutoff', '2026-12-10T00:00:00Z', '--next', 'v3'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(writes, [
      { method: 'POST', path: '/work-items/wi_5/known-red/waive', body: { reason: 'flaky host', until: '2026-12-20T00:00:00Z' } },
      { method: 'PATCH', path: '/work-items/wi_1', body: { content: '## 范围\n\nx\n\n## 版本计划\n\n- 主线分支：\n- 加票截止：2026-12-10T00:00:00Z\n- 下一版：v3\n\n## 已定\n' } },
    ]);
    assert.equal((await runPf(['file', 'release', 'plan', 'wi_1', '--next', 'v2'], env)).code, 1);
    writes.length = 0;
    r = await runPf(['file', 'release', 'new', '--project', 'polyforge', '--milestone', 'v2'], env);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /milestone v2 has its version ticket already: polyforge#1/);
    r = await runPf(['file', 'release', 'new', '--project', 'polyforge', '--milestone', 'v9', '--next', 'v10'], env);
    assert.equal(r.code, 0, r.stderr);
    const filed = (writes as { body: unknown }[])[0]!.body as { goal: string; milestone: string; attrs: unknown; content: string; bundle_name?: string };
    assert.deepEqual([writes.length, filed.goal, filed.milestone, filed.attrs, filed.bundle_name], [1, '发版 v9', 'v9', { release: { milestone: 'v9' } }, undefined]);
    assert.match(filed.content, /\n## 版本计划\n\n- 主线分支：main\n- 加票截止：\n- 下一版：v10\n/);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file create: past the cutoff the work goes to the next version, --after-cutoff keeps it', { timeout: 30_000 }, async () => {
  const sc = await scratch();
  const writes: { method: string; path: string; body: unknown }[] = [];
  const st = await fakeStation(hubRoutes([release('draft', '## 版本计划\n\n- 加票截止：2026-01-01T00:00:00Z\n- 下一版：v3\n')], writes));
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    let r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'late', '--milestone', 'v2'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /^milestone v2 closed for new work at 2026-01-01T00:00:00Z: filed into v3 \(--after-cutoff keeps v2\)\n/);
    r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'late but in', '--milestone', 'v2', '--after-cutoff'], env);
    assert.equal(r.code, 0, r.stderr);
    r = await runPf(['file', 'create', '--project', 'polyforge', '--goal', 'elsewhere', '--milestone', 'v7'], env);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(writes.map((w) => (w.body as { milestone?: string }).milestone), ['v3', 'v2', 'v7']);
  } finally {
    await st.close();
    sc.cleanup();
  }
});

test('file edit: past the cutoff the move goes to the next version, said even when the write is refused; --after-cutoff keeps it', { timeout: 30_000 }, async () => {
  const sc = await scratch();
  const writes: { method: string; path: string; body: unknown }[] = [];
  const base = hubRoutes([release('draft', '## 版本计划\n\n- 加票截止：2026-01-01T00:00:00Z\n- 下一版：v3\n'), wi({ id: 'wi_5' })], writes).any as (s: Seen) => Answer;
  let refuse = false;
  const st = await fakeStation(new Proxy({}, { get: () => (s: Seen) => refuse && s.method === 'PATCH' ? { status: 409, body: JSON.stringify({ code: 'CORE-409', detail: 'no', extra: { reason: 'IMMUTABLE' } }) } : base(s) }));
  try {
    const env = { ...sc.env, PF_DAEMON_SOCKET: st.socket };
    const said = 'milestone v2 closed for new work at 2026-01-01T00:00:00Z: moved into v3 (--after-cutoff keeps v2)\n';
    let r = await runPf(['file', 'edit', 'wi_5', '--milestone', 'v2'], env);
    assert.deepEqual([r.code, r.stderr], [0, said]);
    r = await runPf(['file', 'edit', 'wi_5', '--milestone', 'v2', '--after-cutoff'], env);
    assert.deepEqual([r.code, r.stderr], [0, '']);
    assert.deepEqual(writes.map((w) => w.body), [{ milestone: 'v3' }, { milestone: 'v2' }]);
    refuse = true;
    r = await runPf(['file', 'edit', 'wi_5', '--milestone', 'v2'], env);
    assert.equal(r.code, 1);
    assert.ok(r.stderr.startsWith(said) && r.stderr.includes('IMMUTABLE: no'), r.stderr);
  } finally {
    await st.close();
    sc.cleanup();
  }
});
