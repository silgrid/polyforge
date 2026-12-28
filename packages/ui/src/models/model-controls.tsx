import { useEffect, useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { catalogModel, effortLabel, harnessFacts, sameModel } from '@polyforge/contract';
import type { HarnessOptions, HarnessPicks, ModelRef } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import { placePopover, roveFocus, useMenu } from '../kit/menu.ts';
import { modelDisplay } from './model-label.ts';
import './model-controls.css';

const effortName = (value?: string) => value ? effortLabel(value) : '未报告';
const modelKey = ({ id, provider }: ModelRef) => JSON.stringify([provider, id]);

type Row = { key: string; label: string; description?: string; disabled?: boolean; choose: () => void };

/**
 * For a session that has no message yet. Choosing another Harness starts the conversation over in a new session of that
 * Harness; `blocked` says why one cannot run.
 */
export type HarnessChoice = {
  current: Harness;
  options: readonly { id: Harness; label: string; blocked?: string }[];
  busy?: boolean;
  choose: (id: Harness) => void;
  onManage?: () => void;
};

/**
 * A session's options (useSessionOptions), or a step's next-dispatch candidate in the run detail's step settings: one
 * control for both.
 */
export type ModelPickerSource = {
  value?: Pick<HarnessOptions, 'requested' | 'runtime' | 'catalog'> & Partial<Pick<HarnessOptions, 'locked'>>;
  saving: boolean; catalogLoading: boolean; noModels?: boolean;
  loadCatalog: () => unknown;
  change: (picks: HarnessPicks) => unknown;
};

export function ModelControls({ options, disabled, harness, harnessId, harnessChoice, onManageConnections,
  allowDefaultEffort = false, offerEffort }: {
  options: ModelPickerSource; disabled: boolean; harness: string; harnessId: Harness | 'unknown'; harnessChoice?: HarnessChoice;
  onManageConnections?: () => void;
  /** A chain row offers clearing the level: the first choice reads 「默认」 and clears it. */
  allowDefaultEffort?: boolean;
  /** Overrides whether the Effort picker shows; a chain row hides it for a model that reports no levels. */
  offerEffort?: boolean;
}) {
  const { value, saving, catalogLoading, loadCatalog, change } = options;
  const locked = disabled || saving;
  const catalog = value?.catalog;
  const models = catalog?.models ?? [];
  const requested = value?.requested;
  const runtime = value?.runtime;
  const active = requested?.model ?? runtime?.model ?? catalog?.defaultModel;
  const model = catalogModel(catalog ?? null, active);
  const efforts = runtime?.efforts && (!requested?.model || sameModel(requested.model, runtime.model)) ? runtime.efforts : model?.efforts;
  const effort = requested?.effort ?? runtime?.effort;
  const modelLabel = model?.name ?? active?.id ?? (options.noModels ? '暂无可用模型' : '模型 —');
  const runtimeFact = runtime?.model ? `运行时 ${modelDisplay(models, runtime.model).title} · Effort ${effortName(runtime.effort)}` : '';
  const modelRows = models.map(({ id, provider, providerName, name, resolvedModel }): Row => ({
    key: modelKey({ id, provider }), label: name, description: providerName ?? provider ?? resolvedModel,
    choose: () => void change({ model: provider ? { id, provider } : { id } }),
  }));
  const effortRows: Row[] = [
    ...(allowDefaultEffort ? [{ key: '', label: '默认', choose: () => void change({ effort: '' }) }] : []),
    ...(efforts ?? []).map((effort): Row => ({ key: effort, label: effortName(effort), choose: () => void change({ effort }) })),
  ];
  const harnessRows = (harnessChoice?.options ?? []).map(({ id, label, blocked }): Row => ({
    key: id, label, description: blocked, disabled: Boolean(blocked), choose: () => { if (id !== harnessChoice?.current) harnessChoice?.choose(id); },
  }));
  const harnessName = harnessChoice?.options.find(item => item.id === harnessChoice.current)?.label ?? harness;
  const offered = offerEffort ?? (harnessId === 'unknown' || harnessFacts[harnessId].effortFlag !== null);
  const effortText = effort ? effortName(effort) : allowDefaultEffort ? '默认' : '—';

  // An empty catalog is read again (once the shared read expires), so models added via 管理连接 appear.
  const readCatalog = () => { if (!catalog?.models.length) void loadCatalog(); };
  const reading = catalogLoading ? '正在读取模型…' : catalog === null ? '无法读取模型目录，请关闭后重试。' : undefined;
  return <div className="session-picker-group">
    {harnessChoice && <Picker kind="harness" name="选择 Harness" caption={harnessName} title={`选择 Harness，当前为 ${harnessName}`}
      heading="选择 Harness" rows={harnessRows} selected={harnessChoice.current} disabled={locked || harnessChoice.busy}
      note={close => harnessRows.some(row => row.disabled) && harnessChoice.onManage && <p>
        <button type="button" className="session-link" onClick={() => { close(); harnessChoice.onManage?.(); }}>打开 Harness 设置</button></p>} />}
    <Picker kind="model" name="选择模型" caption={modelLabel} title={[`选择模型，当前为 ${model?.name ?? active?.id ?? '未设置'}`, runtimeFact].filter(Boolean).join('；')}
      heading="选择模型" rows={modelRows} selected={active && modelKey(active)} disabled={locked} onOpen={readCatalog}
      note={close => !modelRows.length && <p role="status">{reading ?? '暂无可用模型。'}
        {catalog && onManageConnections && <button type="button" className="session-link"
          onClick={() => { close(); onManageConnections(); }}>管理连接</button>}</p>} />
    {offered && <Picker kind="effort" name="选择 Effort" caption={`Effort ${effortText}`}
      title={!efforts?.length && catalog && !allowDefaultEffort ? '此模型不支持 Effort'
        : `调整 Effort，当前为${effort ? effortName(effort) : allowDefaultEffort ? '默认' : '未设置'}`}
      heading={`${harness} · ${modelLabel} · Effort`} rows={effortRows} selected={allowDefaultEffort ? effort ?? '' : effort} disabled={locked} onOpen={readCatalog}
      note={() => !effortRows.length && <p role="status">{reading ?? (active ? '此模型不支持 Effort。' : '请先选择模型。')}</p>} />}
  </div>;
}

function Picker({ kind, name, caption, title, heading, rows, selected, disabled, note, onOpen }: {
  kind: 'harness' | 'model' | 'effort'; name: string; caption: string; title: string; heading: string; rows: Row[]; selected?: string; disabled?: boolean;
  note: (close: () => void) => ReactNode; onOpen?: () => void;
}) {
  const { id, open, setOpen, root, popup, items, triggerProps, close } = useMenu('[role="option"]',
    () => popup.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true }));
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => { if (open) onOpen?.(); }, [open]);
  useLayoutEffect(() => {
    // A session bounds the menu to its pane.
    if (open) return placePopover(popup.current!, root.current!, { within: root.current!.closest('.session-view'), gap: 7, maxWidth: 320, maxHeight: 310 });
  }, [open]);
  return <div className="session-option-anchor" ref={root}>
    <button {...triggerProps} className="session-chip" data-picker={kind} aria-label={name} aria-haspopup="listbox" disabled={disabled}
      title={title}><span>{caption}</span></button>
    {open && <div ref={popup} popover="manual" className="session-option-menu" onKeyDown={event => roveFocus(event, items())}
      onToggle={event => { if (event.newState === 'closed') setOpen(false); }}>
      <div className="session-option-heading" id={`${id}-title`}>{heading}</div>
      <div id={id} role="listbox" aria-labelledby={`${id}-title`} tabIndex={-1}>
        {rows.map(row => <button type="button" role="option" aria-selected={row.key === selected} key={row.key}
          disabled={row.disabled} onClick={() => { close(); row.choose(); }}>
          <span>{row.label}{row.description && <small>{row.description}</small>}</span>
          {row.key === selected && <span aria-hidden="true">✓</span>}
        </button>)}
      </div>
      {note(() => setOpen(false))}
    </div>}
  </div>;
}
