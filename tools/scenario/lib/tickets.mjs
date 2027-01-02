import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { privateKeyFromSeed, publicKeyRaw } from '@polyforge/hub';
import { httpHub } from '../../../test/ts/http-hub.mts';

export function ticketClient({ url, keyFile }, tickets) {
  const apiKey = readFileSync(keyFile, 'utf8').trim();
  const key = privateKeyFromSeed(Buffer.alloc(32));
  const public_key = publicKeyRaw(key).toString('base64');
  const hub = httpHub(url, apiKey);
  hub.setMachineIdentity('fixture', key);
  return {
    async project(repo) {
      await hub.patchProject('scenario', { repos: [{ name: 'project', url: pathToFileURL(repo).href }] });
      return JSON.parse(String(await hub.me())).id;
    },
    async create(wi, lane) {
      const raw = await hub.createWorkItem({
        project: 'scenario',
        goal: `Fixture ${wi}`,
        bundle_name: lane,
        ...(lane && { repo_inventory: [{ name: 'project' }] }),
        content: '## 验收\n- AC1 按车道完成本票。\n\n## 分析\n仅涉及本项目仓库。\n',
      });
      const item = JSON.parse(String(raw));
      if (!item.id) throw Error('Expected a new work item');
      tickets[wi].id = item.id;
      if (lane) await hub.transitionWorkItem(item.id, { from: 'draft', to: 'ready' });
    },
    async getWorkItemRaw(wi) {
      return hub.getWorkItemRaw(tickets[wi].id);
    },
    async followups(project, source) {
      const res = await fetch(`${url}/api/v1/followups?project=${encodeURIComponent(project)}&state=all&source=${encodeURIComponent(source)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
      });
      if (!res.ok) throw Error(`followups: ${res.status}`);
      return (await res.json()).followups ?? [];
    },
    async addComment(wi, comment) {
      return hub.addComment(tickets[wi].id, comment);
    },
    async attrs(wi, patch, previous) {
      await hub.heartbeat({ machine_id: 'fixture', public_key, role: 'interactive' });
      for (const [key, value] of Object.entries(patch)) {
        await hub.writeAttrs(tickets[wi].id, { key, value, if: previous });
      }
    },
  };
}
