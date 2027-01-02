import { hubNamePattern, object as record } from '@polyforge/contract';
import { failure } from '@polyforge/kernel';
import { conflict, save, text } from '@polyforge/settings';
import type { hubs } from './service/hub-settings.ts';

export type HubSectionEditPorts = {
  connections: ReturnType<typeof hubs>;
  readConfigured: <T>(load: () => T) => T;
  reload: (profile: string) => Promise<unknown>;
};

export async function editSection(
  input: Record<string, unknown>,
  { connections, readConfigured, reload }: HubSectionEditPorts,
) {
  const { kind, cas, id } = input;
  const patch = record(input.patch);
  if (!patch || !Object.keys(patch).length || !text(cas)) throw failure(400, '配置字段或值无效。');
  const keys = Object.keys(patch);
  let profile: string;
  if (kind === 'hub') {
    if (Object.keys(input).length !== 4 || !text(id) || !hubNamePattern.test(id) || keys.some(k => k !== 'heartbeat_every')) {
      throw failure(400, '配置字段或值无效。');
    }
    if (!readConfigured(() => connections.read(id).value)) conflict();
    await save(() => connections.update(id, patch as Record<string, never>, { cas }));
    profile = id;
  } else {
    throw failure(400, '配置字段或值无效。');
  }
  await reload(profile).catch(() => conflict('配置已写入，但无法确认已生效。'));
  return { kind: 'hub' } as const;
}
