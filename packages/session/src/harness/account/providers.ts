import type { AccountProvider } from './sign-in.ts';
import { antigravityProvider } from './antigravity.ts';
import { claudeProvider } from './claude.ts';
import { codexProvider } from './codex.ts';

export const accountProviders = (executable: (harness: 'claude' | 'antigravity' | 'codex') => string | undefined, state: string, darwinPty?: string) => ({
  claude: claudeProvider(() => executable('claude'), state, darwinPty),
  antigravity: antigravityProvider(() => executable('antigravity'), state),
  codex: codexProvider(() => executable('codex'), state),
}) satisfies Record<string, AccountProvider>;
