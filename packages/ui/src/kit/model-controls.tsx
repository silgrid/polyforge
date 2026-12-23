import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import { effortLabel, harnessFacts, sameModel } from '@polyforge/contract';
import type { CatalogModel, HarnessOptions, HarnessPicks, ModelRef } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import './model-controls.css';

const effortName = (value?: string) => value ? effortLabel(value) : '未报告';
const modelKey = ({ id, provider }: ModelRef) => JSON.stringify([provider, id]);
const findModel = (models: CatalogModel[], ref?: ModelRef) => models.find(model => sameModel(model, ref)) ??
  models.find(model => model.resolvedModel && model.resolvedModel === ref?.id);
/** A managed connection's provider key reads as the connection's name, which the host sends as providerName. */
const providerName = (models: CatalogModel[], provider?: string) => provider && (models.find(model => model.provider === provider)?.providerName ?? provider);
const modelRefName = (models: CatalogModel[], model?: ModelRef) => model
  ? [providerName(models, model.provider), model.id].filter(Boolean).join(' / ') : '未报告';

type Row = { key: string; label: string; description?: string; disabled?: boolean; choose: () => void };
type Picker = 'harness' | 'model' | 'effort';

/**
 * The Harness of a session that has no message yet (design: the composer's harness chip of a new session). Choosing
 * another one starts the conversation over in a new session of that Harness; `blocked` says why one cannot run.
 */
export type HarnessChoice = {
  current: Harness;
  options: readonly { id: Harness; label: string; blocked?: string }[];
  /** A switch is under way. */
  busy?: boolean;
  choose: (id: Harness) => void;
  onManage?: () => void;
};

/**
 * What the pickers read and change: a session's options (useSessionOptions), or a step's next-dispatch candidate in the
 * run detail's step settings — one Harness → 模型 → Effort control for both.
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
  const [open, setOpen] = useState<Picker>();
  const root = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { value, saving, catalogLoading, loadCatalog, change } = options;
  const menuId = useId();
  const locked = disabled || saving;
  useEffect(() => {
    if (locked) setOpen(undefined);
  }, [locked]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(undefined);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  useLayoutEffect(() => {
    const popup = menu.current;
    const anchor = root.current?.querySelector(`[data-picker="${open}"]`);
    // A session bounds the menu to its pane; everywhere else the viewport bounds it.
    const host = anchor?.closest('.session-view');
    if (!open || !popup || !anchor) return;
    // The menu is as wide as its rows, up to 320px and the bounds (desktop-surfaces.css .composer-choice-menu).
    const place = () => {
      const chip = anchor.getBoundingClientRect();
      const bounds = host?.getBoundingClientRect() ?? {
        left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight, width: window.innerWidth,
      };
      popup.style.maxWidth = `${Math.max(0, Math.min(320, bounds.width - 16))}px`;
      const spaceAbove = chip.top - bounds.top - 14;
      const spaceBelow = bounds.bottom - chip.bottom - 14;
      const content = Math.min(310, popup.scrollHeight);
      const upward = spaceAbove >= content || spaceAbove >= spaceBelow;
      popup.style.maxHeight = `${Math.max(0, Math.min(310, upward ? spaceAbove : spaceBelow))}px`;
      if (upward) {
        popup.style.top = '';
        popup.style.bottom = `${window.innerHeight - chip.top + 7}px`;
      } else {
        popup.style.bottom = '';
        popup.style.top = `${chip.bottom + 7}px`;
      }
      const width = popup.offsetWidth;
      popup.style.left = `${Math.max(bounds.left + 8, Math.min(chip.left, bounds.right - width - 8))}px`;
    };
    popup.showPopover();
    place();
    popup.querySelector<HTMLElement>('[role="listbox"]')?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    if (host) resize.observe(host);
    resize.observe(anchor);
    resize.observe(popup);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [open]);

  const catalog = value?.catalog;
  const models = catalog?.models ?? [];
  const requested = value?.requested;
  const runtime = value?.runtime;
  const active = requested?.model ?? runtime?.model ?? catalog?.defaultModel;
  const model = findModel(models, active);
  const efforts = runtime?.efforts && (!requested?.model || sameModel(requested.model, runtime.model)) ? runtime.efforts : model?.efforts;
  const effort = requested?.effort ?? runtime?.effort;
  const modelLabel = model?.name ?? active?.id ?? (options.noModels ? '暂无可用模型' : '模型 —');
  const runtimeFact = runtime?.model ? `运行时 ${modelRefName(models, runtime.model)} · Effort ${effortName(runtime.effort)}` : '';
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

  function picker(kind: Picker, name: string, caption: string, title: string, heading: string, rows: Row[], selected?: string) {
    const expanded = kind === open;
    const close = () => {
      setOpen(undefined);
      root.current?.querySelector<HTMLButtonElement>(`[data-picker="${kind}"]`)?.focus();
    };
    const select = (row: Row) => { close(); row.choose(); };
    const keyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return;
      event.preventDefault();
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:enabled')];
      if (!buttons.length) return;
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : event.key === 'ArrowDown'
        ? (index + 1) % buttons.length : (index < 0 ? buttons.length - 1 : (index + buttons.length - 1) % buttons.length);
      buttons[next].focus();
    };
    return <div className="session-option-anchor">
      <button className="session-chip" type="button" data-picker={kind} aria-label={name} aria-haspopup="listbox"
        aria-expanded={expanded} aria-controls={expanded ? menuId : undefined} disabled={locked || (kind === 'harness' && harnessChoice?.busy)}
        title={title} onClick={() => {
          if (expanded) { setOpen(undefined); return; }
          setOpen(kind);
          // An empty catalog is read again (once the shared read expires), so models added via 管理连接 appear.
          if (kind !== 'harness' && !catalog?.models.length) void loadCatalog();
        }}><span>{caption}</span></button>
      {expanded && <div ref={menu} popover="manual" className="session-option-menu" onKeyDown={keyDown}>
        <div className="session-option-heading" id={`${menuId}-title`}>{heading}</div>
        <div id={menuId} role="listbox" aria-labelledby={`${menuId}-title`} tabIndex={-1}>
          {rows.map(row => <button type="button" role="option" aria-selected={row.key === selected} key={row.key}
            disabled={row.disabled} onClick={() => select(row)}>
            <span>{row.label}{row.description && <small>{row.description}</small>}</span>
            {row.key === selected && <span aria-hidden="true">✓</span>}
          </button>)}
        </div>
        {!rows.length && <p role="status">{catalogLoading ? '正在读取模型…' : catalog === null ? '无法读取模型目录，请关闭后重试。'
          : kind === 'model' ? '暂无可用模型。' : active ? '此模型不支持 Effort。' : '请先选择模型。'}
          {kind === 'model' && catalog?.models.length === 0 && onManageConnections && <button type="button" className="session-link"
            onClick={() => { setOpen(undefined); onManageConnections(); }}>管理连接</button>}</p>}
        {kind === 'harness' && rows.some(row => row.disabled) && harnessChoice?.onManage && <p>
          <button type="button" className="session-link" onClick={() => { setOpen(undefined); harnessChoice.onManage?.(); }}>打开 Harness 设置</button></p>}
      </div>}
    </div>;
  }
  return <div className="session-picker-group" ref={root} onBlur={event => {
    if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) setOpen(undefined);
  }}>
    {harnessChoice && picker('harness', '选择 Harness', harnessName, `选择 Harness，当前为 ${harnessName}`, '选择 Harness', harnessRows,
      harnessChoice.current)}
    {picker('model', '选择模型', modelLabel, [`选择模型，当前为 ${model?.name ?? active?.id ?? '未设置'}`, runtimeFact].filter(Boolean).join('；'),
      '选择模型', modelRows, active && modelKey(active))}
    {offered && picker('effort', '选择 Effort', `Effort ${effortText}`,
      !efforts?.length && catalog && !allowDefaultEffort ? '此模型不支持 Effort'
        : `调整 Effort，当前为${effort ? effortName(effort) : allowDefaultEffort ? '默认' : '未设置'}`,
      `${harness} · ${modelLabel} · Effort`, effortRows, allowDefaultEffort ? effort ?? '' : effort)}
  </div>;
}
