// The host's /api/settings/projects routes (packages/hub/src/projects.ts).
import { client, pageProjectSettings, settingsProblems } from '@polyforge/contract';
import type { ProjectDetail, ProjectUser, ProjectsList, ProjectSettings, ProjectWrite } from '@polyforge/contract';
import { hostJson, sceneRequest } from '../kit/host-login.ts';

// A refusal is a HostError in the host's words: pf's own text is its `detail`, and the host's `field` names the request
// field it is about (a repo's `name`, `url` or `description`).
const projectsApi = '/api/settings/projects';

export async function readProjects(signal?: AbortSignal): Promise<ProjectsList> {
  return await hostJson(projectsApi, { signal }) as ProjectsList;
}

export async function readProject(profile: string, project: string, signal?: AbortSignal): Promise<ProjectDetail> {
  return await hostJson(`${projectsApi}/detail?${new URLSearchParams({ profile, project })}`, { signal }) as ProjectDetail;
}

export async function searchUsers(profile: string, q: string, signal?: AbortSignal): Promise<{ users: ProjectUser[]; total: number }> {
  const body = await hostJson(`${projectsApi}/users?${new URLSearchParams({ profile, q })}`, { signal });
  if (!Array.isArray(body.users)) throw new Error('主机返回了无法识别的用户列表。');
  return body as { users: ProjectUser[]; total: number };
}

/** The detail is the project after the write, absent when the host could not derive it: read again. */
export async function writeProject(input: ProjectWrite): Promise<{ detail?: ProjectDetail }> {
  const body = await hostJson(projectsApi, { method: 'POST', body: input });
  return body.detail === undefined ? {} : { detail: body.detail as ProjectDetail };
}

/** `settings_rev`: the revision a write replaces; no `settings` while they hold `problems`. */
export type ProjectSettingsRecord = { settings?: ProjectSettings; settings_rev: string; file: string; problems?: ReturnType<typeof settingsProblems> };

const settingsCall = client(sceneRequest);

function settingsRecord(value: unknown): ProjectSettingsRecord {
  const row = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  if (!row) throw new Error('主机未返回项目设置。');
  const { settings_rev, file } = row as ProjectSettingsRecord;
  if (typeof settings_rev !== 'string') throw new Error('主机未返回项目设置的版本。');
  const problems = settingsProblems(row.settings);
  return problems.unknown.length || problems.invalid !== undefined ? { problems, settings_rev, file } : { settings: problems.rest, settings_rev, file };
}

export async function readProjectSettings(profile: string, project: string, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(pageProjectSettings.read, { params: { hub: profile, project }, signal }));
}

/** A stale revision is refused with 409. */
export async function writeProjectSettings(profile: string, project: string,
  input: { settings: ProjectSettings; expected_rev: string }, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(pageProjectSettings.write, { params: { hub: profile, project }, body: input, signal }));
}
