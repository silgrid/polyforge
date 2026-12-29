import type { QuotaSource } from './index.ts';

export const codexQuota = (select: () => string | undefined): QuotaSource => ({
  interval: 60,
  read: async () => { void select; return undefined; },
});
