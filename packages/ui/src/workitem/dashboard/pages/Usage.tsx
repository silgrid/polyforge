import type { CSSProperties } from 'react';
import type { DashboardPageProps } from '../board.ts';
import { matchesProject } from '../board.ts';

export function Usage({ filter, reads, renderQuotaMeters }: DashboardPageProps) {
  const rows = (reads.usage.value?.rows ?? []).filter(row => matchesProject(row.project, filter.project));
  const accounts = reads.quota.value?.accounts ?? [];

  return <>
    <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="用量">
      <header><h2>用量</h2><small>{rows.length} 条</small></header>
      <div className="tile-body">
        <p className="blank">{rows.length ? `这段时间有 ${rows.length} 条用量记录。` : '这段时间没有用量记录。'}</p>
      </div>
    </section>
    <section className="tile" style={{ '--cols': 12 } as CSSProperties} aria-label="账号额度">
      <header><h2>账号额度</h2><small>{accounts.length} 个账号</small></header>
      <div className="tile-body">
        {accounts.length > 0
          ? <ul className="lines">
            {accounts.map(account => <li key={`${account.harness}:${account.account}`}>
              <div className="line">
                <strong>{account.name}</strong>
                {renderQuotaMeters(account.quota)}
              </div>
            </li>)}
          </ul>
          : <p className="blank">还没有已登录的账号。</p>}
      </div>
    </section>
  </>;
}
