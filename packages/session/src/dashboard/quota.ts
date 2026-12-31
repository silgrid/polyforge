import { candidateHarnesses, harnessFacts, harnessLabel, type Harness, type HarnessAccounts, type HarnessQuota, type QuotaReply, type QuotaRow } from '@polyforge/contract';

export type DashboardQuotaSource = {
  harnesses?: readonly Harness[];
  accounts: { list(harness: string): Promise<HarnessAccounts> };
  quota: { read(harness: string): HarnessQuota };
};

const defaultHarnesses = candidateHarnesses.filter(harness => harnessFacts[harness].account);

export async function dashboardQuota(source: DashboardQuotaSource): Promise<QuotaReply> {
  const harnesses = source.harnesses ?? defaultHarnesses;
  const groups = await Promise.all(harnesses.map(async (harness): Promise<QuotaRow[]> => {
    const saved = source.quota.read(harness).accounts;
    const { accounts } = await source.accounts.list(harness);
    const rows: QuotaRow[] = [];
    for (const entry of accounts) {
      const quota = saved[entry.id];
      if (entry.state !== 'signed-in' && !quota) continue;
      const name = entry.name ?? entry.detail ?? (entry.id === 'default' ? harnessLabel(harness) : entry.id);
      rows.push({ harness, account: entry.id, name, ...(quota ? { quota } : {}) });
    }
    return rows;
  }));
  return { accounts: groups.flat() };
}
