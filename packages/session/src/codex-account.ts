import { firstAccount } from '@polyforge/contract';
import { savedAccounts } from './harness/account/saved.ts';

/** Not another account, only a mark: an open session whose process began under an older one starts a new process. */
export const codexAccount = (state: string) => ({ key: savedAccounts(state, 'codex').picked ?? firstAccount, name: '新的登录' });
