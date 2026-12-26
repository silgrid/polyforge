import { useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { errorText, quotaIntervals } from '@polyforge/contract';
import type { AccountQuota, Harness, HarnessQuota, QuotaAction, QuotaInterval, QuotaMeter } from '@polyforge/contract';
import { connectionLost, usePoll } from '@polyforge/ui/kit/browser';
import { InlineRadio, SettingRow } from '@polyforge/ui/kit/components';
import { clockMinute } from '../kit/format.ts';
import { readQuota, updateQuota } from './account-client.ts';
import './harness-quota.css';

/** The host asks the harness by itself: the page reads what it found this often. */
const readMs = 15_000;
/** This often while the first query of an account just signed in to is under way. */
const queryingReadMs = 2_000;
const warnPercent = 80;
const intervals: Readonly<Record<QuotaInterval, string>> = { 0: '关闭', 30: '30 分钟', 60: '1 小时' };

/** Whether the host is at the first query of this signed-in account: it has no result yet and the next query is due. */
const querying = ({ accounts, nextAt }: HarnessQuota, id: string) => !accounts[id] && nextAt !== undefined && Date.parse(nextAt) <= Date.now();

/** A harness's quota as its host keeps it, read while `shown` and again at each new `revision`. `signedIn`: its signed-in accounts. */
export function useHarnessQuota(harness: Harness, shown: boolean, revision: string, signedIn: string[]) {
  const [quota, setQuota] = useState<HarnessQuota>();
  const [readError, setReadError] = useState('');
  // Why the user's own refresh was refused: a read of what is kept does not answer it.
  const [refusal, setRefusal] = useState('');
  const [pending, setPending] = useState(false);
  // A read that began before a write or a new login answers with what was there before it.
  const epoch = useRef(0);
  const accept = (next?: HarnessQuota) => {
    epoch.current++;
    setQuota(next);
    setReadError('');
  };
  usePoll(async signal => {
    const began = epoch.current;
    try {
      const next = await readQuota(harness, signal);
      if (!signal.aborted && began === epoch.current) accept(next);
    } catch (failure) {
      if (!signal.aborted && !connectionLost(failure)) setReadError(errorText(failure));
    }
  }, !shown ? undefined : quota && signedIn.some(id => querying(quota, id)) ? queryingReadMs : readMs, [harness, shown, revision], shown);
  async function update(action: QuotaAction) {
    setRefusal('');
    accept(await updateQuota(harness, action));
  }
  return {
    quota, pending, error: refusal || readError,
    /** Another login: nothing of the last one's shows. */
    forget() {
      setRefusal('');
      accept();
    },
    choose: (interval: QuotaInterval) => update({ interval }),
    async refresh() {
      setPending(true);
      try { await update({ action: 'refresh' }); } catch (failure) { setRefusal(errorText(failure)); }
      finally { setPending(false); }
    },
  };
}

/** What the account's line says of its quota: how old the figures are, or why there are none. */
export function QuotaAge({ quota, id }: { quota?: HarnessQuota; id: string }) {
  if (!quota) return null;
  if (!quota.supported) return <small>不支持查询额度</small>;
  const account = quota.accounts[id];
  if (!account) return <small>{querying(quota, id) ? '正在查询额度…' : '额度未知'}</small>;
  if (account.status === 'unavailable') return <small>查不到额度 · {clockMinute(account.checkedAt)} 查询</small>;
  const age = account.dataAt ? `${clockMinute(account.dataAt)} 更新` : '额度未知';
  return account.status === 'failed' ? <small className="pf-quota-stale">查询失败 · {age}</small> : <small>{age}</small>;
}

function MeterRow({ meter }: { meter: QuotaMeter }) {
  if (meter.type === 'balance') return <div className="pf-quota-meter" role="group" aria-label={meter.label} data-type="balance">
    <span>{meter.label}</span>
    <span className="pf-quota-figure">{meter.unit ? `${meter.total} ${meter.unit}` : meter.total}</span>
    {meter.parts && <small>{meter.parts.map(({ label, total }) => `${label} ${total}`).join(' · ')}</small>}
  </div>;
  const used = meter.usedPercent === undefined ? undefined : Math.round(meter.usedPercent);
  const figure = used === undefined ? '未知' : `已用 ${used}%`;
  const reset = !meter.resetsAt ? '重置时间未知' : Date.parse(meter.resetsAt) > Date.now() ? `${clockMinute(meter.resetsAt)} 重置` : '已过重置时间';
  return <div className="pf-quota-meter" role="group" aria-label={meter.label} data-warn={used !== undefined && used >= warnPercent || undefined}>
    <span>{meter.label}</span>
    {used === undefined ? <div className="pf-settings-download-bar" />
      : <div className="pf-settings-download-bar" role="meter" aria-label={meter.label} aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={used} aria-valuetext={figure} style={{ '--progress': used / 100 } as CSSProperties} />}
    <span className="pf-quota-figure">{figure}</span>
    <small>{reset}</small>
  </div>;
}

/** An account's meters, a line each. */
export function QuotaMeters({ account }: { account?: AccountQuota }) {
  if (account?.meters.length) return <div className="pf-quota-meters">
    {account.meters.map((meter, index) => <MeterRow key={meter.type === 'limit' ? meter.id : index} meter={meter} />)}
  </div>;
  return account?.status === 'ok' ? <p className="pf-settings-muted">没有额度限制的窗口</p> : null;
}

/** How often the host asks by itself, for all the harness's accounts; `action`: what stands beside the row's name. */
export function QuotaIntervalRow({ quota, onInterval, action }: {
  quota: HarnessQuota; onInterval: (interval: QuotaInterval) => Promise<void>; action?: ReactNode;
}) {
  const { interval, nextAt, note } = quota;
  const next = !nextAt ? '仅手动刷新' : Date.parse(nextAt) > Date.now() ? `下次 ${clockMinute(nextAt)}` : '正在更新';
  return <SettingRow className="pf-quota-interval" label={<><span>自动刷新额度</span><small>{next}</small>{note && <small className="pf-quota-note">{note}</small>}</>}>
    {action}
    <InlineRadio label="自动刷新额度" layout="bare" value={String(interval)}
      options={quotaIntervals.map(value => ({ value: String(value), label: intervals[value] }))}
      onChange={value => onInterval(Number(value) as QuotaInterval)} />
  </SettingRow>;
}
