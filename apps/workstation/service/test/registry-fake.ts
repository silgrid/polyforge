import { createHash } from 'node:crypto';
import { decodeWorkflowArchive, encodeWorkflowArchive, workflowArchiveHash } from '@polyforge/pf-core/aihub';
import type { FakeStation } from './station-fake.ts';
import { ok, refuse } from './station-fake.ts';

// The AIHub workflow registry as REG-HUB answers it (RUN/lanes/REG-HUB/interface.md §1–§2), held in memory behind a
// fake station's /aihub: publish (base as the optimistic lock, only the publisher adds versions), the catalog, a
// workflow with its versions, an archive by its content hash, delete (tombstone), and a project's installs with the
// re-pin of its unclaimed work items. `absent`: an AIHub without the registry — every registry route answers the
// router's plain-text 404.

type Version = { name: string; version: number; content_hash: string; contract: number; built_against: string; size: number;
  policy_summary: unknown; published_at: string; files: { path: string; size: number; sha256: string }[]; archive: Buffer };
type Workflow = { name: string; publisher_user_id: string; publisher_name: string; derived_from: string | null; status: string;
  created_at: string; deleted_at: string | null; deleted_by: string | null; versions: Version[]; scope: 'global' | 'project'; project?: string };
type Install = { project_id: string; name: string; version: number; content_hash: string; installed_by: string; installed_at: string };

export type Me = { id: string; display_name?: string; user_type?: 'human' | 'machine'; role?: string };

export interface FakeRegistry {
  readonly workflows: Map<string, Workflow>;
  readonly installs: Map<string, Install>;
  /** the work items an install re-pins (`project\0name` → ids), answered as `repinned` */
  readonly unclaimed: Map<string, string[]>;
  /** who the key answers for (GET /api/v1/me) */
  me: Me;
  /** the registry routes answer the router's plain-text 404 (an older AIHub); `absentOn`: only for these Cells */
  absent: boolean;
  readonly absentOn: Set<string>;
  /**
   * the AIHub's program is current: GET /api/v1/fleet/live (pf's absence probe) answers, so an absent registry is a
   * store awaiting its database upgrade; false (the default): it answers the plain-text 404 too, a program before it
   */
  current: boolean;
  /** seeds a version as `publisher` published it: files path → text (a global workflow unless `project` names one) */
  seed(name: string, files: Record<string, string>, publisher?: string, extra?: { derived_from?: string | null; policy_summary?: unknown; project?: string }): Version;
}

const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const now = () => new Date('2026-12-05T08:00:00Z').toISOString();
const bare = ({ archive: _archive, files: _files, ...row }: Version) => row;
const withFiles = ({ archive: _archive, ...row }: Version) => row;
const view = (workflow: Workflow, versions: boolean) => {
  const { versions: all, ...row } = workflow;
  if (row.project) Object.assign(row, { project_id: `prj_${row.project}` });
  const latest = all.at(-1)!;
  return { ...row, latest_version: latest.version, latest: bare(latest), ...(versions ? { versions: all.map(bare) } : {}) };
};

export function fakeRegistry(station: FakeStation, me: Me = { id: 'usr_owner', display_name: 'Owner', user_type: 'human', role: 'writer' }): FakeRegistry {
  const workflows = new Map<string, Workflow>();
  const installs = new Map<string, Install>();
  const unclaimed = new Map<string, string[]>();
  const registry: FakeRegistry = {
    workflows, installs, unclaimed, me, absent: false, absentOn: new Set(), current: false,
    seed(name, files, publisher = 'usr_owner', extra = {}) {
      const entries = Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.from(text) }));
      return add(name, publisher, encodeWorkflowArchive(entries), extra.derived_from ?? null, extra.policy_summary ?? null, extra.project);
    },
  };
  const notThere = () => ({ status: 404, text: '404 page not found\n' });

  function add(name: string, publisher: string, archive: Buffer, derived: string | null, summary: unknown, project?: string): Version {
    let workflow = workflows.get(name);
    if (!workflow) {
      workflow = { name, publisher_user_id: publisher, publisher_name: publisher === 'usr_owner' ? 'Owner' : publisher, derived_from: derived, status: 'active',
        created_at: now(), deleted_at: null, deleted_by: null, versions: [], scope: project ? 'project' : 'global', ...project ? { project } : {} };
      workflows.set(name, workflow);
    }
    const files = decodeWorkflowArchive(archive).map(file => ({ path: file.path, size: file.bytes.length, sha256: sha(file.bytes) }));
    const version: Version = { name, version: workflow.versions.length + 1, content_hash: workflowArchiveHash(archive), contract: 1, built_against: 'dev',
      size: files.reduce((n, file) => n + file.size, 0), policy_summary: summary, published_at: now(), files, archive };
    workflow.versions.push(version);
    return version;
  }

  const found = (name: string) => workflows.get(name);
  station.hub('GET', '/api/v1/me', () => ok(registry.me));
  station.hub('GET', '/api/v1/fleet/live', () => registry.current
    ? ok({ as_of: now(), stale_after_seconds: 60, drop_after_seconds: 300, admin_view: false, machines: [] }) : notThere());
  station.hub('GET', '/api/v1/workflows', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const all = [...workflows.values()].filter(row => req.query.get('include_deleted') === '1' || row.status === 'active');
    return ok({ workflows: all.sort((a, b) => a.name < b.name ? -1 : 1).map(row => view(row, false)) });
  });
  station.hub('GET', '/api/v1/workflows/{name}', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const workflow = found(req.path.split('/')[4]);
    return workflow ? ok(view(workflow, true)) : refuse('CORE-404', 'workflow not found');
  });
  station.hub('GET', '/api/v1/workflows/{name}/versions/{v}', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const [, , , , name, , v] = req.path.split('/');
    const version = found(name)?.versions.find(row => row.version === Number(v));
    return version ? ok(withFiles(version)) : refuse('CORE-404', 'version not found');
  });
  station.hub('GET', '/api/v1/workflow-archives/{hex}', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const hex = req.path.split('/')[4];
    for (const workflow of workflows.values()) {
      const version = workflow.versions.find(row => row.content_hash === `sha256:${hex}`);
      if (version) return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: version.archive };
    }
    return refuse('CORE-404', 'archive not found');
  });
  station.hub('POST', '/api/v1/workflows/{name}/versions', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const name = req.path.split('/')[4];
    const body = req.json();
    const archive = Buffer.from(String(body.archive ?? ''), 'base64');
    if (workflowArchiveHash(archive) !== body.content_hash) return refuse('CORE-400', 'hash mismatch', { reason: 'WORKFLOW_HASH_MISMATCH' });
    if (registry.me.user_type === 'machine') return refuse('AUTH-403', 'a machine user publishes nothing');
    const workflow = found(name);
    if (body.base === 0 && workflow) return refuse('CORE-409', 'name taken', { reason: 'WORKFLOW_NAME_TAKEN' });
    // A new workflow names its scope (owner 12-05); a new version may name none.
    if (body.base === 0 && body.scope !== 'global' && !(body.scope === 'project' && body.project)) return refuse('CORE-400', 'a new workflow names its scope');
    if (body.base !== 0 && !workflow) return refuse('CORE-404', 'workflow not found');
    if (workflow) {
      if (workflow.publisher_user_id !== registry.me.id) return refuse('AUTH-403', 'only its publisher adds a version');
      if (workflow.status === 'deleted') return refuse('CORE-409', 'deleted', { reason: 'WORKFLOW_DELETED' });
      if (body.base !== workflow.versions.at(-1)!.version) return refuse('CORE-409', 'base is stale', { reason: 'WORKFLOW_BASE_STALE' });
      if (workflow.versions.some(row => row.content_hash === body.content_hash)) return refuse('CORE-409', 'same content', { reason: 'WORKFLOW_SAME_CONTENT' });
      if (body.derived_from) return refuse('CORE-400', 'derived_from goes with base 0 only');
    }
    const version = add(name, registry.me.id, archive, body.derived_from ?? null, body.policy_summary ?? null, body.base === 0 && body.scope === 'project' ? body.project : undefined);
    // A new project workflow is installed into its project in the same transaction.
    if (body.base === 0 && body.scope === 'project') {
      installs.set(`${body.project}\0${name}`, { project_id: body.project, name, version: 1, content_hash: version.content_hash, installed_by: registry.me.id, installed_at: now() });
    }
    return ok(withFiles(version), 201);
  });
  station.hub('POST', '/api/v1/workflows/{name}/widen', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const workflow = found(req.path.split('/')[4]);
    if (!workflow) return refuse('CORE-404', 'workflow not found');
    if (workflow.publisher_user_id !== registry.me.id) return refuse('AUTH-403', 'only its publisher widens it');
    if (workflow.status === 'deleted') return refuse('CORE-409', 'deleted', { reason: 'WORKFLOW_DELETED' });
    Object.assign(workflow, { scope: 'global' });
    delete workflow.project;
    return ok(view(workflow, false));
  });
  station.hub('DELETE', '/api/v1/workflows/{name}', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const workflow = found(req.path.split('/')[4]);
    if (!workflow) return refuse('CORE-404', 'workflow not found');
    if (workflow.publisher_user_id !== registry.me.id && registry.me.role !== 'admin') return refuse('AUTH-403', 'only its publisher or an admin deletes it');
    if (workflow.status !== 'deleted') Object.assign(workflow, { status: 'deleted', deleted_at: now(), deleted_by: registry.me.id });
    return ok(view(workflow, false));
  });
  const installView = (row: Install) => ({ ...row, status: found(row.name)!.status, latest_version: found(row.name)!.versions.at(-1)!.version });
  station.hub('GET', '/api/v1/projects/{id}/workflows', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const project = req.path.split('/')[4];
    return ok({ installs: [...installs.values()].filter(row => row.project_id === project).sort((a, b) => a.name < b.name ? -1 : 1).map(installView) });
  });
  station.hub('PUT', '/api/v1/projects/{id}/workflows/{name}', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const [, , , , project, , name] = req.path.split('/');
    const workflow = found(name);
    if (!workflow) return refuse('CORE-404', 'workflow not found');
    if (workflow.status === 'deleted') return refuse('CORE-409', 'deleted', { reason: 'WORKFLOW_DELETED' });
    if (workflow.project && workflow.project !== project) return refuse('CORE-409', 'a project workflow installs in its own project', { reason: 'WORKFLOW_PROJECT_SCOPED' });
    const body = req.json() ?? {};
    const version = workflow.versions.find(row => row.version === (body.version || workflow.versions.at(-1)!.version));
    if (!version) return refuse('CORE-404', 'version not found');
    const install: Install = { project_id: project, name, version: version.version, content_hash: version.content_hash, installed_by: registry.me.id, installed_at: now() };
    installs.set(`${project}\0${name}`, install);
    const repinned = body.repin_unclaimed ? unclaimed.get(`${project}\0${name}`) ?? [] : [];
    return ok({ install: installView(install), repinned });
  });
  station.hub('DELETE', '/api/v1/projects/{id}/workflows/{name}', req => {
    if (registry.absent || registry.absentOn.has(req.profile)) return notThere();
    const [, , , , project, , name] = req.path.split('/');
    const install = installs.get(`${project}\0${name}`);
    if (!install) return refuse('CORE-404', 'not installed');
    installs.delete(`${project}\0${name}`);
    return ok(installView(install));
  });
  return registry;
}
