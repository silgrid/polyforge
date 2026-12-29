import type { Adapter } from './types.ts';

export function createCodexAdapter(select: () => string | undefined, state: string, ready: () => boolean | Promise<boolean>): Adapter {
  void select;
  void state;
  return {
    protocol: 'codex',
    available: async () => ready(),
    start: async () => { throw new Error('Codex sessions are not built yet.'); },
  };
}
