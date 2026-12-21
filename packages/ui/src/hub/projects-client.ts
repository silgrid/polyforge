// 设置 → Polyforge → 项目: the host's /api/settings/projects routes (packages/hub/src/projects.ts); the shapes and the
// repo input rules are @polyforge/contract's (packages/contract/src/projects.ts).
import { client, op } from '@polyforge/contract';
import type { ProjectDetail, ProjectUser, ProjectsList, ProjectSettings, ProjectWrite } from '@polyforge/contract';
import { hostJson, sceneRequest } from '../kit/host-login.ts';

// A refusal is a HostError in the host's words; pf's own text rides along as its `detail` for the 「详情」 fold (ui.tsx
// useSettingsAction), and the host's `field` names the request field it is about (a repo's `name`, `url` or `description`).
const api = '/api/settings/projects';

export async function readProjects(signal?: AbortSignal): Promise<ProjectsList> {
  return await hostJson(api, { signal }) as ProjectsList;
}

export async function readProject(profile: string, project: string, signal?: AbortSignal): Promise<ProjectDetail> {
  return await hostJson(`${api}/detail?${new URLSearchParams({ profile, project })}`, { signal }) as ProjectDetail;
}

export async function searchUsers(profile: string, q: string, signal?: AbortSignal): Promise<{ users: ProjectUser[]; total: number }> {
  const body = await hostJson(`${api}/users?${new URLSearchParams({ profile, q })}`, { signal });
  if (!Array.isArray(body.users)) throw new Error('主机返回了无法识别的用户列表。');
  return body as { users: ProjectUser[]; total: number };
}

/** A project write; the answer's detail is the project after it (absent when the host could not derive it: read again). */
export async function writeProject(input: ProjectWrite): Promise<{ detail?: ProjectDetail }> {
  const body = await hostJson(api, { method: 'POST', body: input });
  return body.detail === undefined ? {} : { detail: body.detail as ProjectDetail };
}


/** One project's stored settings and the revision a write replaces. */
export type ProjectSettingsRecord = { settings: ProjectSettings; settings_rev: number };
/** The station settings route body: the aiHub.ProjectSettingsRequest shape. */
export type ProjectSettingsWrite = { settings: ProjectSettings; expected_rev: number };

const settingsCall = client(sceneRequest);
const settingsOps = {
  read: op('http', 'GET /api/projects/{hub}/{project}/settings', ['user', 'device']),
  write: op('http', 'PUT /api/projects/{hub}/{project}/settings', ['user', 'device']),
};

function settingsRecord(value: unknown): ProjectSettingsRecord {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (!row || !row.settings || typeof row.settings !== 'object' || Array.isArray(row.settings)) throw new Error('主机未返回项目设置。');
  const rev = row.settings_rev;
  if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < 0) throw new Error('主机未返回项目设置的版本。');
  return { settings: row.settings as ProjectSettings, settings_rev: rev };
}

/** Reads a project's AIHub settings through the station route. */
export async function readProjectSettings(profile: string, project: string, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(settingsOps.read, { params: { hub: profile, project }, signal }));
}

/** Writes a project's AIHub settings under its revision; a stale revision is refused with 409. */
export async function writeProjectSettings(profile: string, project: string, input: ProjectSettingsWrite, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(settingsOps.write, { params: { hub: profile, project }, body: input, signal }));
}
