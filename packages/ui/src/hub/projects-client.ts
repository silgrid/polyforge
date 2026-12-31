import type { JiraOptions, JiraProject, ProjectDetail, ProjectJira, ProjectUser, ProjectsList, ProjectWrite } from '@polyforge/contract';
import { hostJson } from '../kit/host-login.ts';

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
