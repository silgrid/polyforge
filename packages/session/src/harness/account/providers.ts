import type { AccountProvider } from './sign-in.ts';
import { antigravityProvider } from './antigravity.ts';
import { claudeProvider } from './claude.ts';

export const accountProviders = (executable: (harness: 'claude' | 'antigravity') => string | undefined, state: string, darwinPty?: string) => ({
  claude: claudeProvider(() => executable('claude'), state, darwinPty),
  antigravity: antigravityProvider(() => executable('antigravity'), state),
}) satisfies Record<string, AccountProvider>;
