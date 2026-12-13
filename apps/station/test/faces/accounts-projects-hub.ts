// The AIHubs the project route tests run against (test/station-fake.ts): one world for every Cell — the registry rows
// (`cells`) and, per Cell, an AIHub (`hubs[<profile>]`: who its key is, its users and projects) — answered the way AIHub
// does after polyforge#286 (GET /api/v1/me, the user search, self-service project creation, display names on member
// rows, LAST_MAINTAINER, a project PATCH replacing the whole repo list, descriptions included), or, for a hub marked
// `old`, the way an AIHub before it does (no /api/v1/me: its router's "404 page not found", admin-only lists and
// creation, a search read as a user id). A refusal writes nothing. `faults["<profile>/<op>"]` (or `faults["<op>"]`)
// replaces one op's answer — ops: cell-list, whoami, users-search, projects-list, projects-get, projects-create,
// projects-patch, members-add (a member PATCH that adds or changes one), members-remove, users-list, users-create,
// api-keys-create (users.ts: an admin's routes; a key's plaintext answered once) — with `{refuse: code,
// detail?, extra?}`, `{stderr: text}` (DAEMON-500), `{timeout: true}`, `{garbage: true}` (a body that is no JSON) or
// `{wait: "<file in dir>"}` (held until the file appears).
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fakeStation, ok, refuse } from '../station-fake.ts';
import type { FakeReply, FakeRequest, FakeStation } from '../station-fake.ts';

type World = Record<string, any>;

/** One AIHub request as a test reads it: its Cell, `<METHOD> <path>[?query]`, and its JSON body. */
export type HubCall = { profile: string; request: string; body?: any };

export function projectsHub(dir: string, world: World): FakeStation & { world: World; calls(): HubCall[] } {
  const s = fakeStation({ root: dir, cells: { default: {} } });
  const calls: HubCall[] = [];

  const faulted = async (profile: string, op: string, answer: () => FakeReply): Promise<FakeReply> => {
    const fault = world.faults?.[`${profile}/${op}`] ?? world.faults?.[op];
    if (fault?.refuse) return refuse(fault.refuse, fault.detail ?? fault.refuse, fault.extra);
    if (fault?.timeout) return new Promise(() => {});
    if (fault?.garbage) return { text: '{not json' };
    if (fault?.stderr) return refuse('DAEMON-500', fault.stderr);
    if (fault?.wait) while (!existsSync(join(dir, fault.wait))) await delay(10);
    return answer();
  };

  s.route('GET', '/profiles', () => faulted('', 'cell-list', () => ok({ dir: '/fixture/config', profiles: world.cells, index: [] })), 'host');

  const handle = async (req: FakeRequest): Promise<FakeReply> => {
    const body = req.json();
    calls.push({ profile: req.profile, request: `${req.method} ${req.path}${req.rawQuery ? `?${req.rawQuery}` : ''}`, ...(body !== undefined ? { body } : {}) });
    const hub = world.hubs[req.profile];
    if (!hub) return refuse('DAEMON-404', `no Cell named ${req.profile}`);
    const me = hub.users.find((user: any) => user.id === hub.me);
    const admin = me.role === 'admin';
    const scoped = (project: any) => !hub.scope || hub.scope === project.id;
    const memberOf = (project: any, id = me.id) => project.members.find((member: any) => member.user_id === id);
    const row = (member: any) => {
      const user = hub.users.find((candidate: any) => candidate.id === member.user_id);
      return hub.old ? { user_id: member.user_id, role: member.role }
        : { ...member, display_name: user?.display_name ?? '', user_type: user?.user_type ?? 'human' };
    };
    const shown = (project: any) => ({ ...project, members: project.members.map(row) });
    const find = (key: string) => hub.projects.find((project: any) => project.name === key || project.id === key);
    const readable = (project: any) => project && scoped(project) && (admin || memberOf(project));
    const manages = (project: any) => admin || memberOf(project)?.role === 'maintainer';
    const key = decodeURIComponent(/^\/api\/v1\/projects\/([^/]+)$/.exec(req.path)?.[1] ?? '');

    if (req.method === 'GET' && req.path === '/api/v1/api-keys') {
      return admin ? ok({ items: [{ id: 'tok_a', user_id: me.id, revoked_at: hub.revoked }] }) : refuse('AUTH-403', 'admin role required');
    }
    if (req.method === 'DELETE' && req.path === '/api/v1/api-keys/tok_a') {
      if (!admin) return refuse('AUTH-403', 'admin role required');
      hub.revoked = '2026-01-02';
      return ok({});
    }
    if (req.method === 'GET' && req.path === '/api/v1/machines') {
      return admin ? ok({ machines: [{ id: 'laptop', operator_id: 'usr_admin', stale: false }] }) : refuse('AUTH-403', 'admin role required');
    }
    if (req.method === 'PUT' && req.path === '/api/v1/machines/laptop/primary') {
      if (me.id !== 'usr_admin') return refuse('AUTH-403', 'operator required');
      hub.primary = 'laptop';
      return ok({ primary_machine_id: hub.primary });
    }
    if (req.method === 'GET' && req.path === '/api/v1/me') {
      return faulted(req.profile, 'whoami', () => hub.old ? { status: 404, text: '404 page not found' }
        : ok({ id: me.id, primary_machine_id: hub.primary, display_name: me.display_name, user_type: me.user_type, role: me.role, ...(hub.scope ? { project_scope: hub.scope } : {}) }));
    }
    if (req.path === '/api/v1/users' || req.path === '/api/v1/api-keys') {
      const op = req.path === '/api/v1/api-keys' ? 'api-keys-create' : req.method === 'GET' ? 'users-list' : 'users-create';
      return faulted(req.profile, op, () => {
        if (!admin) return refuse('AUTH-403', 'admin role required');
        if (op === 'users-list') {
          const items = hub.users.map((user: any) => ({ email: '', api_tokens: [], created_at: '2026-11-01T00:00:00Z', ...user }));
          return ok({ items, total: items.length });
        }
        if (op === 'users-create') {
          const kind = body?.user_type || 'human';
          if (!String(body?.display_name ?? '').trim() || (kind === 'human' && !body?.email)) return refuse('CORE-400', 'display_name required; a human user needs an email');
          const user = { id: `usr_new${hub.users.length}`, display_name: body.display_name, email: body.email ?? '', user_type: kind,
            role: body?.role || 'writer', api_tokens: [], created_at: '2026-12-05T00:00:00Z' };
          hub.users.push(user);
          return ok(user);
        }
        const user = hub.users.find((candidate: any) => candidate.id === body?.user_id);
        if (!user) return refuse('CORE-404', `user ${body?.user_id} not found`);
        const token = { id: `tok_${(user.api_tokens?.length ?? 0) + 1}_${user.id}`, name: body?.name ?? '', created_at: '2026-12-05T00:00:00Z' };
        user.api_tokens = [...user.api_tokens ?? [], token];
        return ok({ token, plain: `pf_secret_${token.id}` }, 201);
      });
    }
    if (req.method === 'GET' && req.path === '/api/v1/users/search') {
      return faulted(req.profile, 'users-search', () => {
        if (hub.old) return admin ? refuse('CORE-404', 'user search') : refuse('AUTH-403', 'admin role required');
        if (!admin && !hub.projects.some((project: any) => scoped(project) && memberOf(project)?.role === 'maintainer')) {
          return refuse('AUTH-403', 'user search needs an admin or a project maintainer');
        }
        const q = (req.query.get('q') ?? '').trim().toLowerCase();
        const items = hub.users.filter((user: any) => user.user_type === 'human' && user.display_name.toLowerCase().includes(q))
          .sort((a: any, b: any) => a.display_name.localeCompare(b.display_name) || a.id.localeCompare(b.id))
          .map(({ id, display_name, user_type }: any) => ({ id, display_name, user_type }));
        return ok({ items: items.slice(0, 20), total: items.length });
      });
    }
    if (req.method === 'GET' && req.path === '/api/v1/projects') {
      return faulted(req.profile, 'projects-list', () => {
        if (hub.old && !admin) return refuse('AUTH-403', 'admin role required');
        const all = req.query.get('include_deactivated') === '1';
        const items = hub.projects.filter((project: any) => readable(project) && (all || project.status === 'active')).map(shown);
        return ok({ items, total: items.length });
      });
    }
    if (req.method === 'GET' && key) {
      return faulted(req.profile, 'projects-get', () => {
        const project = find(key);
        return readable(project) ? ok(shown(project)) : refuse('CORE-404', `project ${key} not found`);
      });
    }
    if (req.method === 'POST' && req.path === '/api/v1/projects') {
      return faulted(req.profile, 'projects-create', () => {
        const name = String(body?.name ?? '');
        if (me.user_type === 'machine' || (hub.old && !admin) || (hub.scope && !admin)) return refuse('AUTH-403', 'creating a project needs a human user with an unscoped key');
        if (!/^[a-z0-9][a-z0-9-_]{0,39}$/.test(name)) return refuse('CORE-400', `invalid project name ${name}`);
        if (hub.projects.some((project: any) => project.name === name)) return refuse('CORE-409', `project ${name} already exists`);
        const project = { id: `prj_${name}`, name, description: body?.description ?? '', status: 'active', repos: [],
          members: hub.old ? [] : [{ user_id: me.id, role: 'maintainer' }], created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' };
        hub.projects.push(project);
        return ok(shown(project));
      });
    }
    if (req.method === 'PATCH' && key) {
      const members = body?.members !== undefined || body?.remove_members !== undefined;
      return faulted(req.profile, members ? (body?.remove_members ? 'members-remove' : 'members-add') : 'projects-patch', () => {
        const project = find(key);
        if (!members) {
          if (!project) return refuse('CORE-404', `project ${key} not found`);
          if (!scoped(project) || !manages(project)) return refuse('AUTH-403', 'project patch requires admin or project maintainer');
          if (body?.repos !== undefined) project.repos = structuredClone(body.repos);
          return ok(shown(project));
        }
        if (!readable(project)) return refuse('CORE-404', `project ${key} not found`);
        if (!manages(project)) return refuse('AUTH-403', 'managing members needs the project maintainer role or admin');
        const next = structuredClone(project.members);
        for (const { user_id: user, role } of body?.members ?? []) {
          if (!hub.users.some((candidate: any) => candidate.id === user)) return refuse('CORE-404', `user ${user} not found`);
          const existing = next.find((member: any) => member.user_id === user);
          if (existing) existing.role = role;
          else next.push({ user_id: user, role });
        }
        for (const user of body?.remove_members ?? []) {
          if (!hub.users.some((candidate: any) => candidate.id === user)) return refuse('CORE-404', `user ${user} not found`);
          next.splice(0, next.length, ...next.filter((member: any) => member.user_id !== user));
        }
        const maintainers = (list: any[]) => list.filter(member => member.role === 'maintainer').length;
        if (!hub.old && maintainers(project.members) > 0 && maintainers(next) === 0) {
          return refuse('CORE-409', `project "${project.name}" would be left without a maintainer: make another member maintainer first`,
            { reason: 'LAST_MAINTAINER' });
        }
        project.members = next;
        return ok(shown(project));
      });
    }
    return refuse('CORE-404', `fake AIHub: no ${req.method} ${req.path}`);
  };
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE', 'PUT']) s.hub(method, '/api/v1/{rest...}', handle);
  return Object.assign(s, { world, calls: () => calls });
}
