// 设置 → Polyforge → 项目: the host's /api/settings/projects routes (packages/hub/src/projects.ts); the shapes and the
// repo input rules are @polyforge/contract's (packages/contract/src/projects.ts).
import type { ProjectDetail, ProjectUser, ProjectsList, ProjectWrite } from '@polyforge/contract';
import { hostJson } from '../kit/host-login.ts';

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
