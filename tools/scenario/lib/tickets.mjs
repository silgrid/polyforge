import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
export function ticketClient({ url, keyFile }, runner, tickets) {
  const seed = Buffer.alloc(32);
  function invoke(call, ...args) {
    const input = JSON.stringify([{ as: 'admin', call, args }]);
    const [result] = JSON.parse(execFileSync(runner, ['--base', url, '--key-file', keyFile,
      '--machine-id', 'fixture', '--seed-hex', seed.toString('hex')], { input, env: {}, stdio: 'pipe' }));
    if (result.err) throw Error(`${call}: ${JSON.stringify(result.err)}`);
    return result.ok.json === undefined ? Buffer.from(result.ok.b64, 'base64') : JSON.parse(result.ok.json);
  }
  return {
    project(repo) {
      invoke('PatchProject', 'scenario', { repos: [{ name: 'project', url: pathToFileURL(repo).href }] });
      return JSON.parse(invoke('Me')).id;
    },
    create(wi, lane) {
      const item = JSON.parse(invoke('CreateWorkItem', { project: 'scenario', goal: `Fixture ${wi}`,
        bundle_name: lane, ...(lane && { repo_inventory: [{ name: 'project' }] }), content: '## 验收\n- AC1 按车道完成本票。\n\n## 分析\n仅涉及本项目仓库。\n' }));
      if (!item.id) throw Error('Expected a new work item');
      tickets[wi].id = item.id;
      if (lane) invoke('TransitionWorkItem', item.id, { from: 'draft', to: 'ready' });
    },
    async getWorkItemRaw(wi) { return invoke('GetWorkItemRaw', tickets[wi].id); },
    async followups(project, source) {
      const res = await fetch(`${url}/api/v1/followups?project=${encodeURIComponent(project)}&state=all&source=${encodeURIComponent(source)}`, {
        headers: { Authorization: `Bearer ${readFileSync(keyFile, 'utf8').trim()}` },
      });
      if (!res.ok) throw Error(`followups: ${res.status}`);
      return (await res.json()).followups ?? [];
    },
    async addComment(wi, comment) { return invoke('AddComment', tickets[wi].id, comment); },
    async attrs(wi, patch, previous) {
      const { privateKeyFromSeed, publicKeyRaw } = await import('@polyforge/hub');
      const public_key = publicKeyRaw(privateKeyFromSeed(seed)).toString('base64');
      invoke('Heartbeat', { machine_id: 'fixture', public_key, role: 'interactive' });
      for (const [key, value] of Object.entries(patch)) {
        invoke('WriteAttrs', tickets[wi].id, { key, value, if: previous });
      }
    },
  };
}
