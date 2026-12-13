import { useEffect, useState } from 'react';
import { errorText } from '../../../../../packages/contract/src/index.ts';
import { dateMinute } from '@polyforge/ui/kit/browser';
import { openQuestions, readButlers, restartButler, saveHandoverThreshold } from '../butler-client.ts';
import type { ButlerRow, ButlerState, ButlerView } from '../butler-client.ts';
import { InlineField } from '@polyforge/ui/kit/components';
import { Button, Empty, Help, Row, Section } from '@polyforge/ui/kit/components';

const states: Record<ButlerState, string> = {
  running: '在跑', starting: '启动中', restarting: '重启中', stopped: '已停止', 'no-model': '没有可用模型',
};
const kilo = (value: number) => `${Math.round(value / 1000)}k`;

function ButlerLine({ row, onRestarted }: { row: ButlerRow; onRestarted: (row?: ButlerRow) => void }) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const facts = [row.harness && row.model && `${row.harness} · ${row.model}`, row.context && `上下文 ${kilo(row.context.used)} / ${kilo(row.context.threshold)}`,
    row.lastHandoverAt && `最近交接 ${dateMinute(row.lastHandoverAt)}`, openQuestions(row).length > 0 && `待你确认 ${openQuestions(row).length} 件`].filter(Boolean);
  return <Row label={row.project}>
    <span className="pf-settings-grow pf-butler-line" data-state={row.state}>
      <span className="pf-butler-state">● {states[row.state]}{row.reason && (row.state === 'stopped' || row.state === 'no-model') ? `：${row.reason}` : ''}</span>
      {facts.length > 0 && <small>{facts.join(' · ')}</small>}
      {state.error && <small className="pf-settings-error" role="alert">{state.error}</small>}
    </span>
    <Button size="small" disabled={state.busy} onClick={async () => {
      setState({ busy: true });
      try { onRestarted(await restartButler(row.cell, row.project)); setState({}); } catch (error) { setState({ error: errorText(error) }); }
    }}>{state.busy ? '重启中…' : '重启'}</Button>
  </Row>;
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
  return <Section title="自动运行" scope="host" className="pf-settings-butlers" id="butlers">
    <Help>主机为这个 AIHub 映射的每个项目各起一个管家，领取就绪的工单并盯着运行；需要你定的事在「运行态」里问你。</Help>
    {!read ? <p className="pf-settings-muted" role="status">正在读取管家…</p>
      : read.error !== undefined ? <p className="pf-settings-error" role="alert">无法读取管家：{read.error}</p>
      : rows.length === 0 ? <Empty>没有映射的项目</Empty>
      : rows.map(row => <ButlerLine key={row.project} row={row} onRestarted={next => {
        if (next) setRead(current => current?.value ? { value: { ...current.value, rows: current.value.rows.map(item =>
          item.cell === next.cell && item.project === next.project ? next : item) } } : current);
        else setAgain(value => value + 1);
      }} />)}
    {threshold !== undefined && <InlineField label="交接阈值" value={String(threshold)} inputMode="numeric" mono
      description="上下文用量到这里时，管家写交接并换一个新会话（tokens，不严格）。"
      validate={value => /^\d+$/.test(value) && Number(value) >= 50_000 && Number(value) <= 2_000_000 ? undefined : '请输入 50000 到 2000000 之间的整数。'}
      onSave={async value => {
        const next = await saveHandoverThreshold(Number(value));
        setRead(current => current?.value ? { value: { ...current.value, handoverThreshold: next } } : current);
      }} />}
  </Section>;
}
