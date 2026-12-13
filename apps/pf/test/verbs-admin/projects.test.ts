import { workCalls } from '../../src/shared/work.ts';
// projects.test.ts — `pf projects` in-process (polyforge#286 dev.29 C3).
//
// Part 1 ports the Go tests the cli-unit replay cannot run (they drive Run
// in-process with an explicit stdin and a terminal seam, so the recording
// holds run-0 requests only): projects_delete_test.go (5 + the help face),
// w30_projects_verbs_test.go (3), w290_projects_list_test.go (2).
//
// Part 2 is the owner's dev.30 addition (not in the Go pf): `projects
// patch` writes a repo's description — the op takes
// the whole ProjectRepo[] list, the CLI's structured entry is
// --repos-json <json|@file|->; the old --repos keeps Go's semantics byte for
// byte, so a description is dropped by it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tty } from '../../src/verbs/admin/projects.ts';
import { fakeStation, runAt, type HubReq } from './helpers.ts';

const T = { timeout: 20_000 };
const cannedDeleteResult = '{"id":"prj_doomed","name":"doomed","work_items":2,"dry_run":false}';

/** Pins the terminal seam for one test (Go: withTerminalStdin). */
async function withTerminal<R>(terminal: boolean, fn: () => Promise<R>): Promise<R> {
  const old = tty.stdinIsTerminal;
  tty.stdinIsTerminal = () => terminal;
  try {
    return await fn();
  } finally {
    tty.stdinIsTerminal = old;
  }
}

const sent = (reqs: HubReq[]) => reqs.map((r) => `${r.method} ${r.path}`);

// ---- projects_delete_test.go -------------------------------------------------

test('TestProjectsDeleteNonTTYRefuses: no --yes on a non-TTY stdin refuses naming --yes, zero requests', T, async () => {
  const st = await fakeStation(() => ({ body: cannedDeleteResult }));
  try {
    const r = await runAt(st, ['projects', 'delete', 'doomed']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'pf: projects delete: stdin is not a terminal and --yes was not given (the delete is irreversible; re-run with --yes, after `pf backup` — the backup does not include the git repos)\n');
    assert.deepEqual(st.hub, []);
  } finally {
    await st.close();
  }
});

test('TestProjectsDeleteYes: --yes is exactly one plain DELETE', T, async () => {
  const st = await fakeStation(() => ({ body: cannedDeleteResult }));
  try {
    const r = await runAt(st, ['projects', 'delete', 'doomed', '--yes']);
    assert.deepEqual(r, { code: 0, stdout: 'deleted project doomed (prj_doomed), 2 work item(s)\n', stderr: '' });
    assert.deepEqual(sent(st.hub), ['DELETE /api/v1/projects/doomed']);
  } finally {
    await st.close();
  }
});

test('TestProjectsDeleteTTYConfirm: a terminal runs the dry run, then deletes on the typed name; a wrong name cancels after the dry run', T, async () => {
  const st = await fakeStation((r) => ({ body: r.path.endsWith('?dry_run=1') ? '{"id":"prj_doomed","name":"doomed","work_items":2,"dry_run":true}' : cannedDeleteResult }));
  try {
    await withTerminal(true, async () => {
      const ok = await runAt(st, ['projects', 'delete', 'doomed'], { stdin: 'doomed\n' });
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(ok.stderr, 'project doomed (prj_doomed): 2 work item(s), terminal check: passed\nthe delete is irreversible and takes no automatic backup: run `pf backup` first (it does not include the git repos)\ntype the project name to confirm: ');
      assert.equal(ok.stdout, 'deleted project doomed (prj_doomed), 2 work item(s)\n');
      assert.deepEqual(sent(st.hub), ['DELETE /api/v1/projects/doomed?dry_run=1', 'DELETE /api/v1/projects/doomed']);

      const wrong = await runAt(st, ['projects', 'delete', 'doomed'], { stdin: 'nope\n' });
      assert.equal(wrong.code, 1);
      assert.match(wrong.stderr, /pf: projects delete: canceled \("nope" does not name the project "doomed"\)\n$/);
      assert.deepEqual(sent(st.hub).slice(2), ['DELETE /api/v1/projects/doomed?dry_run=1']);
    });
  } finally {
    await st.close();
  }
});

test('TestProjectsDeleteTypedError: a typed refusal renders the envelope; --json re-emits it raw', T, async () => {
  const envelope = '{"code":"CORE-409","detail":"project doomed has non-terminal work items: doomed#1"}';
  const st = await fakeStation(() => ({ status: 409, body: envelope }));
  try {
    const r = await runAt(st, ['projects', 'delete', 'doomed', '--yes']);
    assert.deepEqual(r, { code: 1, stdout: '', stderr: 'pf: CORE-409: project doomed has non-terminal work items: doomed#1\n' });
    const j = await runAt(st, ['--json', 'projects', 'delete', 'doomed', '--yes']);
    assert.equal(j.code, 1);
    assert.equal(j.stderr.trim(), envelope);
  } finally {
    await st.close();
  }
});

test('TestProjectsDeleteJSONPassthrough: --json hands the success body through', T, async () => {
  const st = await fakeStation(() => ({ body: cannedDeleteResult }));
  try {
    const r = await runAt(st, ['--json', 'projects', 'delete', 'doomed', '--yes']);
    assert.deepEqual(r, { code: 0, stdout: cannedDeleteResult + '\n', stderr: '' });
  } finally {
    await st.close();
  }
});

test('TestProjectsDeleteHelp: `pf help projects` covers the delete verb and the backup-first instruction', T, async () => {
  const st = await fakeStation(() => ({ body: '{}' }));
  try {
    const r = await runAt(st, ['help', 'projects']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /projects delete/);
    assert.match(r.stdout, /backup/);
  } finally {
    await st.close();
  }
});

// ---- w30_projects_verbs_test.go ----------------------------------------------

test('TestProjectsDeactivateRestoreVerbs: one POST per door, one report line, no prompt', T, async () => {
  for (const tc of [
    { sub: 'deactivate', path: '/api/v1/projects/doomed/deactivate', want: 'deactivated project doomed\n', status: 'deactivated' },
    { sub: 'restore', path: '/api/v1/projects/doomed/restore', want: 'restored project doomed\n', status: 'active' },
  ]) {
    const st = await fakeStation(() => ({ body: `{"id":"prj_doomed","name":"doomed","status":"${tc.status}"}` }));
    try {
      const r = await runAt(st, ['projects', tc.sub, 'doomed']);
      assert.deepEqual(r, { code: 0, stdout: tc.want, stderr: '' });
      assert.deepEqual(sent(st.hub), [`POST ${tc.path}`]);
    } finally {
      await st.close();
    }
  }
});

test('TestProjectsDeactivateRendersTypedRefusal: the typed 409 renders through the shared envelope', T, async () => {
  const st = await fakeStation(() => ({
    status: 409,
    body: '{"code":"CORE-409","detail":"project doomed cannot be deactivated while it has non-terminal work items (wrap, fail or cancel them first, or wait for them to finish): doomed#1, doomed#2","extra":{"reason":"NON_TERMINAL_WORK_ITEMS","work_items":["doomed#1","doomed#2"]}}',
  }));
  try {
    const r = await runAt(st, ['projects', 'deactivate', 'doomed']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, 'pf: CORE-409: project doomed cannot be deactivated while it has non-terminal work items (wrap, fail or cancel them first, or wait for them to finish): doomed#1, doomed#2\n');
  } finally {
    await st.close();
  }
});

test('TestProjectsListViewSelectsDeactivated: no flag by default; --show-deactivated adds include_deactivated=1; the row is marked', T, async () => {
  const canned = '{"items":[{"id":"prj_live","name":"live","status":"active"},{"id":"prj_ghost","name":"ghost","status":"deactivated"}],"total":2}';
  for (const tc of [
    { args: ['projects', 'list'], path: '/api/v1/projects' },
    { args: ['projects', 'list', '--show-deactivated'], path: '/api/v1/projects?include_deactivated=1' },
  ]) {
    const st = await fakeStation(() => ({ body: canned }));
    try {
      const r = await runAt(st, tc.args);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, 'ID         NAME\n---------  --------------------\nprj_live   live\nprj_ghost  ghost  (deactivated)\n');
      assert.deepEqual(sent(st.hub), [`GET ${tc.path}`]);
    } finally {
      await st.close();
    }
  }
});

// ---- w290_projects_list_test.go ----------------------------------------------

test('TestW290ProjectsListMemberAnswer: one GET whatever the role; --json passes the body through; the table renders', T, async () => {
  const memberList = '{"items":[{"id":"prj_a","name":"alpha","description":"the alpha line","status":"active","repos":[],"members":[{"user_id":"usr_m","role":"writer"}],"created_at":"2026-11-30T00:00:00Z","updated_at":"2026-11-30T00:00:00Z"}],"total":2}';
  for (const tc of [
    { args: ['--json', 'projects', 'list'], path: '/api/v1/projects', out: memberList + '\n' },
    { args: ['--json', 'projects', 'list', '--show-deactivated'], path: '/api/v1/projects?include_deactivated=1', out: memberList + '\n' },
    { args: ['projects', 'list'], path: '/api/v1/projects', out: 'ID     NAME\n-----  -----\nprj_a  alpha\n' },
  ]) {
    const st = await fakeStation(() => ({ body: memberList }));
    try {
      const r = await runAt(st, tc.args);
      assert.deepEqual(r, { code: 0, stdout: tc.out, stderr: '' });
      assert.deepEqual(sent(st.hub), [`GET ${tc.path}`]);
    } finally {
      await st.close();
    }
  }
});

test('TestW290ProjectsListUnauthorized: AUTH-401 is a client-class failure (exit 1)', T, async () => {
  const st = await fakeStation(() => ({ status: 401, body: '{"code":"AUTH-401","detail":"missing api key"}' }));
  try {
    const r = await runAt(st, ['--json', 'projects', 'list']);
    assert.equal(r.code, 1);
    assert.equal(r.stderr, '{"code":"AUTH-401","detail":"missing api key"}\n');
  } finally {
    await st.close();
  }
});

// ---- the repo description (the owner's dev.30 addition) --------------------

/** A stateful AIHub with one project: GET answers it, PATCH replaces its repos as the server does (store.go: the list as sent). */
function oneProject() {
  const project: Record<string, unknown> = { id: 'prj_1', name: 'alpha', description: '', status: 'active', repos: [], members: [], created_at: 't', updated_at: 't' };
  return {
    project,
    handler: (r: HubReq) => {
      if (r.path !== '/api/v1/projects/alpha') return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
      if (r.method === 'PATCH') {
        const body = JSON.parse(r.body) as { repos?: unknown };
        if (body.repos !== undefined) project.repos = body.repos;
      }
      return { body: JSON.stringify(project) };
    },
  };
}

test('repos description: --repos-json writes the whole list with descriptions, `projects get --json` reads them back', T, async () => {
  const p = oneProject();
  const st = await fakeStation(p.handler);
  try {
    const list = '[{"name":"app","url":"https://h/app.git","description":"the service"},{"name":"docs","url":"file:///x/docs.git"}]';
    const w = await runAt(st, ['projects', 'patch', 'alpha', '--repos-json', list]);
    assert.deepEqual(w, { code: 0, stdout: 'project alpha updated\n', stderr: '' });
    assert.equal(st.hub[0]!.body, '{"repos":[{"name":"app","url":"https://h/app.git","description":"the service"},{"name":"docs","url":"file:///x/docs.git"}]}');
    const g = await runAt(st, ['--json', 'projects', 'get', 'alpha']);
    assert.equal(g.code, 0, g.stderr);
    assert.deepEqual((JSON.parse(g.stdout) as { repos: unknown }).repos, [
      { name: 'app', url: 'https://h/app.git', description: 'the service' },
      { name: 'docs', url: 'file:///x/docs.git' },
    ]);
  } finally {
    await st.close();
  }
});

test('repos description: the old --repos keeps Go semantics — a full name=url replacement, so a description is dropped', T, async () => {
  const p = oneProject();
  p.project.repos = [{ name: 'app', url: 'https://h/app.git', description: 'the service' }];
  const st = await fakeStation(p.handler);
  try {
    const w = await runAt(st, ['projects', 'patch', 'alpha', '--repos', 'app=https://h/app.git']);
    assert.deepEqual(w, { code: 0, stdout: 'project alpha updated\n', stderr: '' });
    assert.equal(st.hub[0]!.body, '{"repos":[{"name":"app","url":"https://h/app.git"}]}');
    const g = await runAt(st, ['--json', 'projects', 'get', 'alpha']);
    assert.deepEqual((JSON.parse(g.stdout) as { repos: unknown }).repos, [{ name: 'app', url: 'https://h/app.git' }]);
  } finally {
    await st.close();
  }
});

test('repos description: --repos-json reads @file and - (stdin); [] clears; names and urls are trimmed like --repos', T, async () => {
  const p = oneProject();
  const st = await fakeStation(p.handler);
  const dir = mkdtempSync(join(tmpdir(), 'c3-repos-'));
  try {
    const file = join(dir, 'repos.json');
    writeFileSync(file, '[{"name":" app ","url":" https://h/app.git ","description":" kept as written "}]\n');
    const f = await runAt(st, ['projects', 'patch', 'alpha', `--repos-json=@${file}`]);
    assert.equal(f.code, 0, f.stderr);
    assert.equal(st.hub.at(-1)!.body, '{"repos":[{"name":"app","url":"https://h/app.git","description":" kept as written "}]}');
    const s = await runAt(st, ['projects', 'patch', 'alpha', '--repos-json', '-'], { stdin: '[{"name":"b","url":"u","description":""}]' });
    assert.equal(s.code, 0, s.stderr);
    assert.equal(st.hub.at(-1)!.body, '{"repos":[{"name":"b","url":"u"}]}');
    const c = await runAt(st, ['projects', 'patch', 'alpha', '--repos-json', '[]']);
    assert.equal(c.code, 0, c.stderr);
    assert.equal(st.hub.at(-1)!.body, '{"repos":[]}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await st.close();
  }
});

test('repos description: --repos-json refusals are local (nothing written) and --repos/--repos-json are exclusive', T, async () => {
  const p = oneProject();
  const st = await fakeStation(p.handler);
  try {
    const cases: [string[], string][] = [
      [['--repos', 'a=u', '--repos-json', '[]'], 'pf: projects patch: --repos and --repos-json are exclusive\n'],
      [['--repos-json', '{"name":"a","url":"u"}'], 'pf: projects patch: --repos-json must be a JSON array of {"name","url","description"} objects\n'],
      [['--repos-json', 'null'], 'pf: projects patch: --repos-json must be a JSON array of {"name","url","description"} objects\n'],
      [['--repos-json', '[{"name":"a"}]'], 'pf: projects patch: --repos-json entry 1: name and url are required (non-blank strings)\n'],
      [['--repos-json', '[{"name":"a","url":"u"},{"name":" ","url":"u"}]'], 'pf: projects patch: --repos-json entry 2: name and url are required (non-blank strings)\n'],
      [['--repos-json', '[{"name":"a","url":"u","description":7}]'], 'pf: projects patch: --repos-json entry 1: description must be a string\n'],
      [['--repos-json', '[{"name":"a","url":"u","desc":"x"}]'], 'pf: projects patch: --repos-json entry 1: unknown key "desc" (want name, url, description)\n'],
      [['--repos-json', '[1]'], 'pf: projects patch: --repos-json entry 1: want an object {"name","url","description"}\n'],
      [['--repos-json', '@/nonexistent/repos.json'], 'pf: projects patch: --repos-json: open /nonexistent/repos.json: no such file or directory\n'],
    ];
    for (const [flags, want] of cases) {
      const r = await runAt(st, ['projects', 'patch', 'alpha', ...flags]);
      assert.deepEqual({ code: r.code, stdout: r.stdout, stderr: r.stderr }, { code: 1, stdout: '', stderr: want }, flags.join(' '));
    }
    const bad = await runAt(st, ['projects', 'patch', 'alpha', '--repos-json', '[{']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /^pf: projects patch: --repos-json is not valid JSON: /);
    assert.deepEqual(st.hub, []);
  } finally {
    await st.close();
  }
});

test('repos description: the op takes the whole ProjectRepo[] list (the station page writes descriptions through it)', T, async () => {
  const { projectsPatch } = await import('@polyforge/hub');
  const p = oneProject();
  const st = await fakeStation(p.handler);
  try {
    const { newProxyClient } = await import('../../src/transport/index.ts');
    const hub = newProxyClient(st.socket, 'default');
    const ctx = { hub, engine: { request: () => Promise.reject(new Error('no engine')) }, ...workCalls, profile: 'default', identity: { user: '', step: '', task: '' }, env: {}, cwd: '/', now: () => new Date() };
    const raw = await projectsPatch(ctx, { project: 'alpha', repos: [{ name: 'app', url: 'https://h/app.git', description: 'the service' }] });
    assert.deepEqual((JSON.parse(String(raw)) as { repos: unknown }).repos, [{ name: 'app', url: 'https://h/app.git', description: 'the service' }]);
    assert.equal(st.hub[0]!.body, '{"repos":[{"name":"app","url":"https://h/app.git","description":"the service"}]}');
    await assert.rejects(projectsPatch(ctx, { project: 'alpha', repos: [{ name: '', url: 'u' }] }), /repo 1: name and url are required/);
    assert.equal(st.hub.length, 1);
  } finally {
    await st.close();
  }
});
