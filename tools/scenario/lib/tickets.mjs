import { execFileSync } from 'node:child_process';

// Only the live-test client receives the private Hub's temporary key-file path.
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
    create(wi) {
      const item = JSON.parse(invoke('CreateWorkItem', { project: 'scenario', goal: `Fixture ${wi}` }));
      if (!item.id) throw Error('Expected a new work item');
      tickets[wi].id = item.id;
    },
    async getWorkItemRaw(wi) { return invoke('GetWorkItemRaw', tickets[wi].id); },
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
