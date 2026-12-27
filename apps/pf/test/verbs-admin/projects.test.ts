import { contextWork } from '@polyforge/execution';
import { checkVersionTicket, milestoneAfterCutoff } from '@polyforge/host';
const workCalls = contextWork({ versionCheck: checkVersionTicket, cutoff: milestoneAfterCutoff });
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeStation, type Seen } from '../helpers.ts';

const T = { timeout: 20_000 };

/** A stateful AIHub with one project: GET answers it, PATCH replaces its repos as the server does (store.go: the list as sent). */
function oneProject() {
  const project: Record<string, unknown> = { id: 'prj_1', name: 'alpha', description: '', status: 'active', repos: [], members: [], created_at: 't', updated_at: 't' };
  return {
    project,
    handler: (r: Seen) => {
      if (r.path !== '/aihub/api/v1/projects/alpha') return { status: 404, body: '{"code":"CORE-404","detail":"no such project"}' };
      if (r.method === 'PATCH') {
        const body = JSON.parse(r.body) as { repos?: unknown };
        if (body.repos !== undefined) project.repos = body.repos;
      }
      return { body: JSON.stringify(project) };
    },
  };
}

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
    assert.equal(st.seen[0]!.body, '{"repos":[{"name":"app","url":"https://h/app.git","description":"the service"}]}');
    await assert.rejects(projectsPatch(ctx, { project: 'alpha', repos: [{ name: '', url: 'u' }] }), /repo 1: name and url are required/);
    assert.equal(st.seen.length, 1);
  } finally {
    await st.close();
  }
});
