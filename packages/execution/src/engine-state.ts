import { dirname } from 'node:path';
import {
  configFile, conflicts, defaultConfigPath, DefaultProfile, defaultServer, indexOf, mappedWorkspaces, workspacePlan,
} from '@polyforge/settings';
import { cli as wire, marshal } from '@polyforge/contract/host';

export const engineRetryFirstMs = 30_000;
export const engineRetryCapMs = 300_000;
export const engineRetrySoonMs = 1000;

export function engineRetryMs(failures: number): number {
  return Math.min(engineRetryFirstMs * 2 ** Math.max(0, failures - 1), engineRetryCapMs);
}

export const engineTextPrefix = '执行引擎';

export function engineDownText(reason: string | undefined): string {
  if (reason === undefined || reason === 'starting') return `${engineTextPrefix}正在启动，请稍后再试。`;
  const why = reason.replace(/\bCells?\b/g, 'AIHub').replace(/\s+/g, ' ').trim().replace(/[。.]$/, '');
  return `${engineTextPrefix}未运行：${why}。修正配置后会自动恢复。`;
}

// Settings must be able to unbind a missing directory even when it prevents engine startup.
export function localRegistry(down: string, file = defaultConfigPath()): string {
  const doc = configFile(file).routing();
  function entry(profile: string) {
    const mapping = workspacePlan(doc, profile);
    return { profile, mapping, server: doc.hub[profile]?.server ?? defaultServer, workspaces: mappedWorkspaces(mapping) };
  }
  const host = entry(DefaultProfile);
  const named = Object.keys(doc.hub).filter(name => name !== DefaultProfile).sort().map(entry);
  const invalid = conflicts(host, named);
  const profiles: wire.ProfileInfo[] = [];
  const index = [];
  for (const { profile, mapping, server } of [host, ...named]) {
    const reason = invalid.get(profile);
    profiles.push({
      profile, file, state: reason ? 'invalid' : 'degraded', valid: !reason,
      ...(reason ? { reason, workspaces: [] } : { server, workspaces: mapping.workspaces(), execution_disabled: down }),
      running: 0, pending: 0, pending_change: '',
    });
    if (!reason) index.push(...indexOf(profile, mapping));
  }
  return marshal(wire.ProfilesResponse, { dir: dirname(file), profiles, index });
}
