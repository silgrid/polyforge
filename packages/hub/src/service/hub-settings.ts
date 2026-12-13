import type { ConfigFile, HubInput, HubSection, Patch, Version } from '@polyforge/settings';

export interface HubConnection extends HubSection { name: string }

export function hubs(file: ConfigFile) {
  const read = (hub: string) => file.read({ hub });
  const list = (): HubConnection[] => Object.entries(file.read().hub).map(([name, settings]) => ({ name, ...settings }));

  async function add(hub: string, settings: HubInput & { api_key: string }) {
    const current = read(hub);
    if (current.value) throw new Error('AIHub ID 已存在。');
    return file.update({ hub }, settings, current);
  }

  function update(hub: string, patch: Patch<Pick<HubSection, 'max_jobs' | 'heartbeat_every'>>, version: Version) {
    return file.update({ hub }, patch, version);
  }

  return {
    read, list, add, update,
    async remove(hub: string, version: Version) {
      if (hub === 'default') throw new Error('不能删除 default 连接。');
      return file.update({ hub }, null, version);
    },
    rotateKey: (hub: string, api_key: string, version: Version) => file.update({ hub }, { api_key }, version),
    setServer: (hub: string, server: string, version: Version) => file.update({ hub }, { server }, version),
  };
}
