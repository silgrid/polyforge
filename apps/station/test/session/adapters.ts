import { createHarnesses } from '@polyforge/host/station';
import { createClaudeAdapter, createPiAdapter, type Access } from '@polyforge/session/service';

const harnesses = createHarnesses({ workspace: '/nonexistent-test-workspace' });
export const claude = createClaudeAdapter(() => harnesses.executable('claude'), '/nonexistent-test-state');
export const pi = createPiAdapter();

// These are request bodies, independent of the host's preset definitions.
export const presets = {
  ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [] },
  guard: { autonomy: 'full', files: 'workspace', network: 'open', confirm: ['push', 'destructive'], deny: [] },
} satisfies Record<string, Access>;
