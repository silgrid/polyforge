import { useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { errorText, quotaIntervals } from '@polyforge/contract';
import type { AccountQuota, Harness, HarnessQuota, QuotaAction, QuotaInterval, QuotaMeter } from '@polyforge/contract';
import { connectionLost, usePoll } from '@polyforge/ui/kit/browser';
import { InlineRadio, SettingRow } from '@polyforge/ui/kit/components';
import { clockMinute } from '../kit/format.ts';
import { readQuota, updateQuota } from './account-client.ts';
import './harness-quota.css';

/** The host asks the harness by itself: the page reads what it found this often. */
const readMs = 15_000;
const warnPercent = 80;
const intervals: Readonly<Record<QuotaInterval, string>> = { 0: '关闭', 30: '30 分钟', 60: '1 小时' };

/** A harness's quota as its host keeps it, read while `shown` and again at each new `revision`. */
export function useHarnessQuota(harness: Harness, shown: boolean, revision: string) {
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
  }, shown ? readMs : undefined, [harness, shown, revision], shown);
  async function update(action: QuotaAction) {
    setRefusal('');
    accept(await updateQuota(harness, action));
  }
  return {
    quota, pending, error: refusal || readError,
    /** The harness has no figures for this account, whose kind of login may be why. */
    without: quota !== undefined && (!quota.supported || quota.accounts.default?.status === 'unavailable'),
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
export function QuotaAge({ quota }: { quota?: HarnessQuota }) {
  if (!quota) return null;
  if (!quota.supported) return <small>不支持查询额度</small>;
  const account = quota.accounts.default;
  if (!account) return <small>额度未知</small>;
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
  const reset = !meter.resetsAt ? '重置时间未知' : Date.parse(meter.resetsAt) > Date.now() ? `${clockMinute(meter.resetsAt)} 重置` : '已过重置时间';
  return <div className="pf-quota-meter" role="group" aria-label={meter.label} data-warn={used !== undefined && used >= warnPercent || undefined}>
    <span>{meter.label}</span>
    {used === undefined ? <div className="pf-settings-download-bar" />
      : <div className="pf-settings-download-bar" role="meter" aria-label={`${meter.label}已用`} aria-valuemin={0} aria-valuemax={100}
        aria-valuenow={used} style={{ '--progress': used / 100 } as CSSProperties} />}
    <span className="pf-quota-figure">{used === undefined ? '未知' : `${used}%`}</span>
    <small>{reset}</small>
  </div>;
}

/** The account's meters, a line each, then how often the host asks by itself. */
export function HarnessQuotaPanel({ quota, onInterval }: {
  quota: HarnessQuota; onInterval: (interval: QuotaInterval) => Promise<void>;
}) {
  if (!quota.supported) return null;
  const { interval, nextAt, note } = quota;
  const account: AccountQuota | undefined = quota.accounts.default;
  const next = !nextAt ? '仅手动刷新' : Date.parse(nextAt) > Date.now() ? `下次 ${clockMinute(nextAt)}` : '正在更新';
  return <>
    {account && account.meters.length > 0 && <div className="pf-quota-meters">
      {account.meters.map((meter, index) => <MeterRow key={meter.type === 'window' ? meter.id : index} meter={meter} />)}
    </div>}
    {account?.status === 'ok' && !account.meters.length && <p className="pf-settings-muted">没有额度限制的窗口</p>}
    <SettingRow className="pf-quota-interval" label={<><span>自动刷新额度</span><small>{next}</small>{note && <small className="pf-quota-note">{note}</small>}</>}>
      <InlineRadio label="自动刷新额度" layout="bare" value={String(interval)}
        options={quotaIntervals.map(value => ({ value: String(value), label: intervals[value] }))}
        onChange={value => onInterval(Number(value) as QuotaInterval)} />
    </SettingRow>
  </>;
}
