import { client, pageProjectSettings, settingsProblems } from '@polyforge/contract';
import type { JiraOptions, JiraProject, ProjectDetail, ProjectJira, ProjectUser, ProjectsList, ProjectSettings, ProjectWrite } from '@polyforge/contract';
import { hostJson, sceneRequest } from '../kit/host-login.ts';

const projectsApi = '/api/settings/projects';

export async function readProjects(signal?: AbortSignal): Promise<ProjectsList> {
  return await hostJson(projectsApi, { signal }) as ProjectsList;
}

export async function readProject(profile: string, project: string, signal?: AbortSignal): Promise<ProjectDetail> {
  return await hostJson(`${projectsApi}/detail?${new URLSearchParams({ profile, project })}`, { signal }) as ProjectDetail;
}

export async function searchUsers(profile: string, q: string, signal?: AbortSignal): Promise<{ users: ProjectUser[]; total: number }> {
  return await hostJson(`${projectsApi}/users?${new URLSearchParams({ profile, q })}`, { signal }) as { users: ProjectUser[]; total: number };
}

export async function writeProject(input: ProjectWrite): Promise<{ detail?: ProjectDetail }> {
  const body = await hostJson(projectsApi, { method: 'POST', body: input });
  return body.detail === undefined ? {} : { detail: body.detail as ProjectDetail };
}

export async function readProjectJira(profile: string, project: string, signal: AbortSignal): Promise<ProjectJira> {
  return await hostJson(`${projectsApi}/jira?${new URLSearchParams({ profile, project })}`, { signal }) as ProjectJira;
}

const jiraChoices = (query: Record<string, string>, signal: AbortSignal) =>
  hostJson(`${projectsApi}/jira/choices?${new URLSearchParams(query)}`, { signal });

export async function readJiraProjects(profile: string, signal: AbortSignal): Promise<JiraProject[]> {
  return (await jiraChoices({ profile }, signal)).projects as JiraProject[] | null ?? [];
}

export async function readJiraOptions(profile: string, jira: string, signal: AbortSignal): Promise<JiraOptions> {
  const { types, done } = await jiraChoices({ profile, jira }, signal) as { [K in keyof JiraOptions]: JiraOptions[K] | null };
  return { types: types ?? [], done: done ?? [] };
}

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

export async function writeProjectSettings(profile: string, project: string,
  input: { settings: ProjectSettings; expected_rev: string }, signal?: AbortSignal): Promise<ProjectSettingsRecord> {
  return settingsRecord(await settingsCall(pageProjectSettings.write, { params: { hub: profile, project }, body: input, signal }));
}
