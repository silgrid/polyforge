import { candidateHarnesses, firstAccount, harnessFacts, harnessLabel, type HarnessQuota, type QuotaReply, type QuotaRow } from '@polyforge/contract';

export type DashboardQuotaSource = {
  accounts: { names(harness: string): Readonly<Record<string, string>> };
  quota: { read(harness: string): HarnessQuota };
};

const accountHarnesses = candidateHarnesses.filter(harness => harnessFacts[harness].account);

export function dashboardQuota(source: DashboardQuotaSource): QuotaReply {
  const rows: QuotaRow[] = [];
  for (const harness of accountHarnesses) {
    const saved = source.quota.read(harness).accounts;
    const names = source.accounts.names(harness);
    for (const [account, quota] of Object.entries(saved)) {
      const called = names[account] || (account === firstAccount ? undefined : account);
      const name = [harnessLabel(harness), called].filter(Boolean).join(' · ');
      rows.push({ harness, account, name, quota });
    }
  }
  return { accounts: rows };
}
