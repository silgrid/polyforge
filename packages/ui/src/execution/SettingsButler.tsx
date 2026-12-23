import { useEffect, useState } from 'react';
import { errorText } from '@polyforge/contract';
import { dateMinute } from '@polyforge/ui/kit/browser';
import { kilo, readButlers, restartButler, saveHandoverThreshold, type ButlerRow, type ButlerState, type ButlerView } from './butler-client.ts';
import { InlineField } from '@polyforge/ui/kit/components';
import { Button, Empty, SettingRow, SettingsSection, SettingBlock } from '@polyforge/ui/kit/components';

const states: Record<ButlerState, string> = {
  running: '在跑', starting: '启动中', restarting: '重启中', stopped: '已停止', 'no-model': '没有可用模型',
};

function ButlerLine({ row, onRestarted }: { row: ButlerRow; onRestarted: (row?: ButlerRow) => void }) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const facts = [row.harness && row.model && `${row.harness} · ${row.model}`, row.context && `上下文 ${kilo(row.context.used)} / ${kilo(row.context.threshold)}`,
    row.lastHandoverAt && `最近交接 ${dateMinute(row.lastHandoverAt)}`, row.pending.length > 0 && `待你确认 ${row.pending.length} 件`].filter(Boolean);
  return <SettingRow label={row.project}>
    <span className="pf-settings-grow pf-butler-line" data-state={row.state}>
      <span className="pf-butler-state">● {states[row.state]}{row.reason && (row.state === 'stopped' || row.state === 'no-model') ? `：${row.reason}` : ''}</span>
      {facts.length > 0 && <small>{facts.join(' · ')}</small>}
      {state.error && <small className="pf-settings-error" role="alert">{state.error}</small>}
    </span>
    <Button size="small" disabled={state.busy} onClick={async () => {
      setState({ busy: true });
      try { onRestarted(await restartButler(row.cell, row.project)); setState({}); } catch (error) { setState({ error: errorText(error) }); }
    }}>{state.busy ? '重启中…' : '重启'}</Button>
  </SettingRow>;
}

/**
 * 「自动运行」 of one AIHub: the host runs a butler for each project it maps, without a switch; a row per project says
 * how it is, and restarts it. The handover threshold is the host's one setting for all of them.
 */
export function SettingsButler({ cell }: { cell: string }) {
  const [read, setRead] = useState<{ value?: ButlerView; error?: string }>();
  const [again, setAgain] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void readButlers(controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ value }); },
      error => { if (!controller.signal.aborted) setRead({ error: errorText(error) }); });
    return () => controller.abort();
  }, [again]);
  const rows = read?.value?.rows.filter(row => row.cell === cell) ?? [];
  const threshold = read?.value?.handoverThreshold;
  return <SettingsSection title="自动运行" className="pf-settings-butlers" id="butlers"
    help="每个映射的项目有一个管家，自动领取就绪的工单；需要你定的事会在「运行态」问你。">
    {!read ? <SettingBlock><p className="pf-settings-muted" role="status">正在读取管家…</p></SettingBlock>
      : read.error !== undefined ? <SettingBlock><p className="pf-settings-error" role="alert">无法读取管家：{read.error}</p></SettingBlock>
      : rows.length === 0 ? <SettingBlock><Empty>没有映射的项目</Empty></SettingBlock>
      : rows.map(row => <ButlerLine key={row.project} row={row} onRestarted={next => {
        if (next) setRead(current => current?.value ? { value: { ...current.value, rows: current.value.rows.map(item =>
          item.cell === next.cell && item.project === next.project ? next : item) } } : current);
        else setAgain(value => value + 1);
      }} />)}
    {threshold !== undefined && <SettingRow label="交接阈值" htmlFor="butler-handover-threshold" help="上下文约到这个值（tokens）时，管家交接给新会话。">
      <InlineField layout="bare" label="交接阈值" value={String(threshold)} inputMode="numeric" mono
      validate={value => /^\d+$/.test(value) && Number(value) >= 50_000 && Number(value) <= 2_000_000 ? undefined : '请输入 50000 到 2000000 之间的整数。'}
      onSave={async value => {
        const next = await saveHandoverThreshold(Number(value));
        setRead(current => current?.value ? { value: { ...current.value, handoverThreshold: next } } : current);
      }} />
    </SettingRow>}
  </SettingsSection>;
}
