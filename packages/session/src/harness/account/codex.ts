import { failure } from '@polyforge/kernel';
import { codexQuota } from '../quota/codex.ts';
import { notFound, unavailable, type AccountProvider } from './sign-in.ts';

const name = 'Codex';

export function codexProvider(select: () => string | undefined, state: string): AccountProvider {
  void state;
  return {
    name,
    read: async () => unavailable(name),
    signIn: () => { throw failure(503, notFound(name)); },
    signOut: async () => { throw failure(503, notFound(name)); },
    quota: codexQuota(select),
  };
}
