// The harnesses that have an account, each with its provider: a new one is a row here and in the contract's harnessFacts.
import type { AccountProvider } from './sign-in.ts';
import { antigravityProvider } from './antigravity.ts';
import { claudeProvider } from './claude.ts';

/**
 * `executable`: the installed command of a harness (harnesses.ts). `state`: the host's state directory. `darwinPty`: the
 * Bundle's pf-pty, on a Mac.
 */
export const accountProviders = (executable: (harness: 'claude' | 'antigravity') => string | undefined, state: string, darwinPty?: string) => ({
  claude: claudeProvider(() => executable('claude'), state, darwinPty),
  antigravity: antigravityProvider(() => executable('antigravity'), state),
}) satisfies Record<string, AccountProvider>;
