import { createAgentTimers } from '../agent-timers.ts';
import { createAgentDeliveryHooks, type AgentDeliveryDeps } from './agent-delivery.ts';
import type { createCommand } from './command.ts';

type TimersDeps = AgentDeliveryDeps & {
  command: ReturnType<typeof createCommand>;
};

export function createTimers(deps: TimersDeps) {
  const delivery = createAgentDeliveryHooks(deps);
  return createAgentTimers(deps.options.state, {
    agent: delivery.agent,
    open: input => delivery.open(input),
    async sendPrompt(sessionId, text, sendId) {
      await deps.command({ kind: 'user' }, {
        session: deps.store.sessions.get(sessionId)!,
        input: { type: 'prompt', message: text },
        images: [],
        sendId,
        verify() {},
        admitWrite() {},
      });
    },
    admitDuty: delivery.admitDuty,
    onAvailable: (sessionId, listener) => delivery.onAvailable(sessionId, 'user', listener),
    echoed: delivery.echoed,
    sessionState: delivery.sessionState,
    onChange: delivery.onChange,
  });
}
