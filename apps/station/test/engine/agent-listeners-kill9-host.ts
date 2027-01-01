import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Router, TokenRegistry } from '@polyforge/identity';
import type { Adapter } from '@polyforge/session/host';
import { executionRoutes } from '../../src/engine/routes.ts';
import { listenStation } from '../../src/faces/socket.ts';
import { stationServices } from '../../src/services.ts';

const root = process.env.TEST_ROOT!;
const state = join(root, 'state');
const workspace = join(root, 'workspace');
const socket = join(root, 'station.sock');
const deliveredLog = join(root, 'delivered.jsonl');
const readyFile = join(root, 'ready');
const mode = process.env.TEST_MODE ?? 'normal';

const adapter: Adapter = {
  available: async () => true,
  async start({ id, onEvent }) {
    if (mode === 'pause-before-prompt') {
      await new Promise(() => {});
    }
    return {
      async prompt(text: string) {
        appendFileSync(deliveredLog, `${JSON.stringify({ sessionId: id, text })}\n`);
        onEvent({ type: 'agent_start' });
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
        if (mode === 'hold-after-echo') return;
        onEvent({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'Bash' });
        onEvent({ type: 'agent_settled' });
      },
      async deliver() {},
      async abort() {},
      close() {},
    };
  },
};

const services = stationServices({
  state,
  workspace,
  adapters: { pi: adapter, claude: adapter },
  listeners: { options: { checkIntervalMs: 100 } },
});

const router = new Router({ hubs: { resolve: () => ({ profile: 'default' }) } } as never);
for (const row of executionRoutes.filter(r => r.scope === 'host' && r.path === '/event/send')) {
  router.registerRoute(row.method, row.path, row.scope, req => row.handler({ services } as never)(req));
}

await listenStation({ socket, router, tokens: new TokenRegistry() });
writeFileSync(readyFile, String(process.pid));
