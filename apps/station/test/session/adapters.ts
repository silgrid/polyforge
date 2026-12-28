import { createHarnesses } from '@polyforge/host/host';
import { createClaudeAdapter, createPiAdapter, type Access } from '@polyforge/session/host';

const harnesses = createHarnesses({ workspace: '/nonexistent-test-workspace' });
export const claude = createClaudeAdapter(() => harnesses.executable('claude'), '/nonexistent-test-state');
export const pi = createPiAdapter();

export const presets = {
  ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [] },
  guard: { autonomy: 'full', files: 'workspace', network: 'open', confirm: ['push', 'destructive'], deny: [] },
} satisfies Record<string, Access>;
