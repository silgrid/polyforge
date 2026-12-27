import { createContext, useContext, useEffect, useId, useRef, useState } from 'react';
import type { CSSProperties, FocusEvent, HTMLAttributes, KeyboardEvent, ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import { Icon } from './ui.tsx';
import { SettingRowContext } from './layout.tsx';

/** A select's choice; `disabled` lists it without letting it be picked (a preset this host cannot start). */
export type SettingsChoice = { value: string; label: string; disabled?: boolean };
import './inline.css';

/*
 * In-place editing for 设置 : a value is edited where it shows, with no edit, save or cancel buttons.
 * - A text value: a click puts the caret in it. Enter saves (a spinner, then a check that fades); an invalid value is not
 *   saved and its reason shows in red under it. A change shows × at its end; × or Esc reverts it.
 * - Focus leaving the field, or its group, cancels; moving between a group's fields does not. A window switch keeps it.
 * - A group (InlineGroup) saves and reverts as one. A refusal naming one of its fields (InlineRefusal) shows under it.
 * - A switch, select, radio or multi-select applies on change; a refusal restores the previous value and says why.
 * - A secret shows 「已配置」; a new value and Enter replace it.
 * - 「＋ 添加…」 (InlineAdd) opens a blank group in place; Enter adds, Esc, × or leaving it drops it.
 */

export type InlinePhase = 'idle' | 'saving' | 'saved';
/** row: label on the left, value on the right (the settings rows); stack: label above (forms); bare: the control alone. */
export type InlineLayout = 'row' | 'stack' | 'bare';
export type InlineCheck = (value: string) => string | undefined;
type Work = void | Promise<void>;
/** An instant change's write; false means nothing was saved yet (no check flashes), e.g. a choice that asks for more. */
type InstantWork = void | false | Promise<void | false>;
type Values = Record<string, unknown>;

const savedFor = 1600;
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * A refused save whose reason is about one field (the host's `field`): an InlineGroup shows it under its field of that
 * name, and at the group's end when it has none.
 */
export class InlineRefusal extends Error {
  readonly field?: string;
  constructor(message: string, field?: string) {
    super(message);
    this.field = field;
  }
}

type Refusal = { message: string; field?: string };

/** A field control's id: its own, else its SettingRow's, else a generated one. */
export function useRowControlId(id?: string) {
  const auto = useId();
  const row = useContext(SettingRowContext).controlId;
  return id ?? row ?? auto;
}

/** The SettingRow's explanation id, for a control to list in aria-describedby beside its own error id. */
export function useRowHelpId() {
  return useContext(SettingRowContext).helpId;
}

/** The control's aria-describedby: the row's explanation id and its own error id, when either exists. */
const describedBy = (...ids: (string | undefined)[]) => ids.filter(Boolean).join(' ') || undefined;

/** One save at a time: its phase (a spinner, then a check that fades) and its refusal. */
function useCommit() {
  const [phase, setPhase] = useState<InlinePhase>('idle');
  const [refusal, setRefusal] = useState<Refusal>();
  const running = useRef(false);
  const mounted = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(timer.current); };
  }, []);
  /** `onRefused` hears a refusal before it shows, while the page still holds the draft. */
  async function commit(work: () => InstantWork, onRefused?: (refusal: Refusal) => void): Promise<boolean> {
    if (running.current) return false;
    running.current = true;
    clearTimeout(timer.current);
    setPhase('saving');
    setRefusal(undefined);
    let result: void | false;
    try { result = await work(); }
    catch (failure) {
      const refused = { message: errorText(failure), ...(failure instanceof InlineRefusal && failure.field ? { field: failure.field } : {}) };
      if (mounted.current) { setPhase('idle'); setRefusal(refused); onRefused?.(refused); }
      return false;
    } finally { running.current = false; }
    if (result === false) {
      if (mounted.current) setPhase('idle');
      return true;
    }
    if (mounted.current) {
      setPhase('saved');
      timer.current = setTimeout(() => setPhase('idle'), savedFor);
    }
    return true;
  }
  const setError = (message: string) => setRefusal(message ? { message } : undefined);
  return { phase, refusal, error: refusal?.message ?? '', setError, commit, busy: () => running.current };
}

/** The spinner while saving, the check after, and × while there is something to revert. */
export function InlineStatus({ phase, dirty, onRevert, hint, label }: {
  phase: InlinePhase; dirty?: boolean; onRevert?: () => void; hint?: string; label?: string;
}) {
  if (phase === 'idle' && !dirty) return null;
  return <span className="pf-inline-status">
    {phase === 'saving' && <span className="pf-inline-spin" role="status" aria-label="正在保存" />}
    {phase === 'saved' && !dirty && <span className="pf-inline-saved" role="status" aria-label="已保存"><Icon name="check" /></span>}
    {dirty && phase !== 'saving' && hint && <small className="pf-inline-hint">{hint}</small>}
    {dirty && phase !== 'saving' && onRevert && <button type="button" className="pf-inline-revert"
      aria-label={label ? `撤销「${label}」的修改` : '撤销修改'} title="撤销（Esc）"
      // Keeps the caret where it is, so the click is not a focus leaving the field.
      onMouseDown={event => event.preventDefault()} onClick={onRevert}><Icon name="close" /></button>}
  </span>;
}

function InlineError({ message, id }: { message?: string; id?: string }) {
  return message ? <p id={id} className="pf-settings-error pf-inline-error" role="alert">{message}</p> : null;
}

type FieldEntry = { check?: (value: unknown) => string | undefined; secret?: boolean; trim?: boolean };
type GroupContextValue = {
  draft: Values;
  set: (name: string, value: unknown) => void;
  register: (name: string, entry: FieldEntry) => () => void;
  fieldError: (name: string) => string | undefined;
  /** Saving: the fields stay focusable (no focus is lost to a disabled field) but read only. */
  saving: boolean;
  readOnly: boolean;
  adding: boolean;
  /** Saves the group, as Enter does: for a control with no text to press Enter in (a list of checkboxes). */
  save: () => void;
  /** One field standing alone (InlineField, InlineSecret): its status and error show at the field. */
  single?: { status: ReactNode; error: string; layout: InlineLayout };
};

const GroupContext = createContext<GroupContextValue | undefined>(undefined);

function useGroup(component: string) {
  const group = useContext(GroupContext);
  if (!group) throw new Error(`${component} must be inside an InlineGroup.`);
  return group;
}

/** A custom control inside an InlineGroup: the draft, its setter, whether the group is saving, and its save. */
export function useInlineGroup<V extends Values = Values>() {
  const { draft, set, saving, readOnly, adding, save } = useGroup('useInlineGroup');
  return { draft: draft as V, set: set as <K extends keyof V & string>(name: K, value: V[K]) => void, saving, readOnly, adding, save };
}

export type InlineGroupProps<V extends Values> = {
  /** The group's accessible name. */
  label: string;
  /** The saved values; the draft starts from them and reverts to them. A secret's saved value is ''. */
  values: V;
  /**
   * Saves the whole draft (text trimmed); `changed` names the fields that differ. Absent: read only. A refusal shows at
   * the group's end, or under the field an InlineRefusal names.
   */
  onSave?: (draft: V, changed: (keyof V & string)[]) => Work;
  /** The group's own rule after each field's; its message shows at the group's end. */
  validate?: (draft: V) => string | undefined;
  /** A new item (InlineAdd): it can always be saved, and Esc, × or leaving it calls onCancel. */
  adding?: boolean;
  onCancel?: (left: boolean) => void;
  /** The focus leaving it keeps the draft: a form with a 取消 of its own. */
  keepOnLeave?: boolean;
  autoFocus?: boolean;
  /** Shown beside × while there is a change; defaults to 「Enter 保存」. */
  hint?: string;
  layout?: InlineLayout;
  className?: string;
  children: ReactNode;
  /** Internal: one field standing alone. */
  single?: boolean;
};

/**
 * Fields saved and reverted together. Its fields are GroupField, GroupSecret, GroupSelect, or any control
 * reading useInlineGroup(). Enter in any field (not a button) saves the group; Esc or × reverts it; focus leaving the group
 * cancels.
 */
export function InlineGroup<V extends Values>({ label, values, onSave, validate, adding = false, onCancel, keepOnLeave, autoFocus, hint,
  layout = 'stack', className, children, single }: InlineGroupProps<V>) {
  // Only the fields typed in: the others follow the saved values, read again meanwhile or not.
  const [draft, setDraft] = useState<Partial<V>>();
  // What a save sent shows until the saved values change, so a reply that lands a moment later does not flicker.
  const [settled, setSettled] = useState<{ base: V; shown: V }>();
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  useEffect(() => {
    if (settled && !same(settled.base, values)) setSettled(undefined);
  }, [settled, values]);
  const { phase, refusal, error, setError, commit, busy } = useCommit();
  const fields = useRef(new Map<string, FieldEntry>());
  const box = useRef<HTMLDivElement>(null);
  // A refusal about one of the group's fields shows under that field; any other at the group's end.
  const refusedField = (name?: string) => !single && name !== undefined && fields.current.has(name) ? name : undefined;
  const hostField = refusedField(refusal?.field);
  const saved = settled && same(settled.base, values) ? settled.shown : values;
  const current: V = draft ? { ...saved, ...draft } : saved;
  const changed = (Object.keys(current) as (keyof V & string)[]).filter(key =>
    fields.current.get(key)?.secret ? Boolean(current[key]) : !same(current[key], saved[key]));
  const dirty = adding || changed.length > 0;
  const readOnly = !onSave;

  useEffect(() => {
    if (!autoFocus) return;
    box.current?.querySelector<HTMLElement>('input:not([type=hidden]), textarea, select')?.focus();
  }, [autoFocus]);

  function set(name: string, value: unknown) {
    if (busy() || readOnly) return;
    setDraft(previous => ({ ...previous, [name]: value }) as Partial<V>);
    setFieldErrors(({ [name]: _, ...rest }) => rest);
    setError('');
  }

  function revert(left = false) {
    setDraft(undefined);
    setFieldErrors({});
    setError('');
    if (adding) onCancel?.(left);
  }

  /** The draft as saved: each text field trimmed unless it opts out. */
  function final(): V {
    const out: Values = { ...current };
    for (const [name, entry] of fields.current) if (entry.trim !== false && typeof out[name] === 'string') out[name] = (out[name] as string).trim();
    return out as V;
  }

  function focusField(name: string) {
    box.current?.querySelector<HTMLElement>(`[data-inline-name="${CSS.escape(name)}"]`)?.focus();
  }

  async function save() {
    if (!onSave || busy() || !dirty) return;
    const next = final();
    const found: Record<string, string> = {};
    for (const [name, entry] of fields.current) {
      const message = entry.check?.(next[name]);
      if (message) found[name] = message;
    }
    if (Object.keys(found).length) {
      setFieldErrors(found);
      focusField(Object.keys(found)[0]);
      return;
    }
    const problem = validate?.(next);
    if (problem) return setError(problem);
    const base = values;
    const keys = changed;
    if (!await commit(() => onSave(next, keys), refused => {
      const field = refusedField(refused.field);
      if (field) focusField(field);
    })) return;
    const shown: Values = { ...next };
    for (const [name, entry] of fields.current) if (entry.secret) shown[name] = '';
    setSettled({ base, shown: shown as V });
    setDraft(undefined);
    setFieldErrors({});
  }

  function leave(event: FocusEvent<HTMLDivElement>) {
    if (keepOnLeave) return;
    const target = event.currentTarget;
    if (event.relatedTarget instanceof Node && target.contains(event.relatedTarget)) return;
    // Switching windows keeps the focused element (document.activeElement): only focus moving elsewhere in the page cancels.
    setTimeout(() => {
      if (!target.isConnected || target.contains(document.activeElement) || busy()) return;
      if (dirty || error || Object.keys(fieldErrors).length) revert(true);
    });
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    // An IME's Enter confirms its candidate; it is not a save.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const target = event.target as HTMLElement;
    if (event.key === 'Escape') {
      if (!dirty && !error && !Object.keys(fieldErrors).length) return;
      // Handled here, so the settings dialog does not close as well.
      event.preventDefault();
      event.stopPropagation();
      revert();
      return;
    }
    if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey) return;
    if (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement || target.tagName === 'SUMMARY') return;
    if (target instanceof HTMLTextAreaElement && event.shiftKey) return;
    event.preventDefault();
    void save();
  }

  const register = useRef((name: string, entry: FieldEntry) => {
    fields.current.set(name, entry);
    return () => { if (fields.current.get(name) === entry) fields.current.delete(name); };
  }).current;
  const showStatus = phase !== 'idle' || (dirty && !readOnly);
  const status = <InlineStatus phase={phase} dirty={dirty && !readOnly} onRevert={() => revert()} label={single ? label : undefined}
    hint={single ? undefined : hint ?? (adding ? 'Enter 添加 · Esc 取消' : 'Enter 保存 · Esc 撤销')} />;
  const context: GroupContextValue = {
    draft: current, set, register, fieldError: name => fieldErrors[name] ?? (name === hostField ? error : undefined),
    saving: phase === 'saving', readOnly, adding, save: () => { void save(); },
    single: single ? { status, error, layout } : undefined,
  };
  const classes = ['pf-inline', single ? 'pf-inline-single' : 'pf-inline-group', single && layout === 'row' ? 'pf-settings-row pf-inline-row' : '', className]
    .filter(Boolean).join(' ');
  return <GroupContext value={context}>
    {/* tabIndex -1: a click on the group's own text keeps the focus in the group. */}
    <div ref={box} role={single ? undefined : 'group'} aria-label={single ? undefined : label} tabIndex={-1} className={classes}
      data-layout={layout} data-adding={adding || undefined} data-dirty={dirty || undefined} data-readonly={readOnly || undefined}
      aria-busy={phase === 'saving' || undefined}
      onBlur={leave} onKeyDown={keyDown}>
      {children}
      {!single && (showStatus || (error && !hostField)) && <div className="pf-inline-group-foot">
        {status}
        <InlineError message={hostField ? undefined : error} />
      </div>}
    </div>
  </GroupContext>;
}

type TextOptions = {
  id?: string;
  label: string;
  description?: ReactNode;
  placeholder?: string;
  multiline?: boolean;
  /** Code-like values (addresses, IDs) in the monospace face. */
  mono?: boolean;
  type?: 'text' | 'url' | 'email';
  inputMode?: HTMLAttributes<HTMLInputElement>['inputMode'];
  maxLength?: number;
  autoComplete?: string;
  /** Text is trimmed before it is checked and saved unless this is false. */
  trim?: boolean;
  layout?: InlineLayout;
};

/** A field's label, control, description and error in the field's layout. */
function FieldShell({ id, label, description, layout, control, error, status }: {
  id: string; label: string; description?: ReactNode; layout: InlineLayout; control: ReactNode; error?: string; status?: ReactNode;
}) {
  const errorId = `${id}-error`;
  const box = <span className="pf-inline-control">{control}{status}</span>;
  if (layout === 'bare') return <>{box}<InlineError id={errorId} message={error} /></>;
  if (layout === 'row') {
    // The row's help runs under the label and the control (settings-view.css .pf-settings-row).
    const parts = <>
      <span className="pf-inline-label"><label htmlFor={id}>{label}</label></span>
      <span className="pf-inline-cell">{box}<InlineError id={errorId} message={error} /></span>
      {description && <small className="pf-inline-description">{description}</small>}
    </>;
    // A field standing alone is its group's row; a group's field is a row of its own.
    return status === undefined ? <div className="pf-settings-row pf-inline-row">{parts}</div> : parts;
  }
  return <div className="pf-inline-stack">
    <label htmlFor={id} className="pf-inline-stack-label">{label}</label>
    {box}
    {description && <small className="pf-inline-description">{description}</small>}
    <InlineError id={errorId} message={error} />
  </div>;
}

function useField(name: string, entry: FieldEntry, ownId?: string) {
  const group = useGroup('A group field');
  const { register } = group;
  const { check, secret, trim } = entry;
  useEffect(() => register(name, { check, secret, trim }), [register, name, check, secret, trim]);
  const id = useRowControlId(ownId);
  const helpId = useRowHelpId();
  const error = group.fieldError(name) ?? group.single?.error;
  const layout = group.single?.layout;
  return { group, id, helpId, error, layout, status: group.single?.status };
}

/** A text field of an InlineGroup; `name` is its key in the group's values. */
export function GroupField({ id: ownId, name, validate, label, description, placeholder, multiline, mono, type = 'text', inputMode, maxLength,
  autoComplete = 'off', trim, layout: own }: TextOptions & { name: string; validate?: InlineCheck }) {
  const check = validate && ((value: unknown) => validate(typeof value === 'string' ? value : ''));
  const { group, id, helpId, error, layout = own ?? 'stack', status } = useField(name, { check, trim }, ownId);
  const value = String(group.draft[name] ?? '');
  const common = {
    id, value, placeholder, maxLength, spellCheck: false, autoComplete, 'data-inline-name': name,
    readOnly: group.readOnly || group.saving, 'aria-invalid': error ? true : undefined,
    'aria-label': layout === 'bare' ? label : undefined, 'aria-describedby': describedBy(helpId, error ? `${id}-error` : undefined),
    className: mono ? 'pf-inline-input pf-inline-mono' : 'pf-inline-input',
  };
  const control = multiline
    ? <textarea {...common} rows={Math.min(8, Math.max(2, value.split('\n').length))} onChange={event => group.set(name, event.target.value)} />
    : <input {...common} type={type} inputMode={inputMode} onChange={event => group.set(name, event.target.value)} />;
  return <FieldShell id={id} label={label} description={description} layout={layout} control={control} error={error} status={status} />;
}

/**
 * A secret of an InlineGroup: 「已配置」 or 「未配置」, never the value; empty keeps the saved one. trim false keeps a secret
 * whose spaces count (a host key) as typed.
 */
export function GroupSecret({ id: ownId, name, configured, validate, label, description, placeholder, layout: own, trim }: {
  id?: string;
  name: string; configured: boolean; validate?: InlineCheck; label: string; description?: ReactNode; placeholder?: string; layout?: InlineLayout;
  trim?: boolean;
}) {
  const check = validate && ((value: unknown) => validate(typeof value === 'string' ? value : ''));
  const { group, id, helpId, error, layout = own ?? 'stack', status } = useField(name, { check, secret: true, trim }, ownId);
  const control = <input id={id} type="password" autoComplete="new-password" spellCheck={false} data-inline-name={name}
    className="pf-inline-input" value={String(group.draft[name] ?? '')} readOnly={group.readOnly || group.saving}
    placeholder={placeholder ?? (configured ? '已配置' : '未配置')} aria-invalid={error ? true : undefined}
    aria-label={layout === 'bare' ? label : undefined} aria-describedby={describedBy(helpId, error ? `${id}-error` : undefined)}
    onChange={event => group.set(name, event.target.value)} />;
  return <FieldShell id={id} label={label} description={description} layout={layout} control={control} error={error} status={status} />;
}

/** A choice of an InlineGroup, saved with the group (not on change). */
export function GroupSelect({ name, label, options, description, placeholder = '请选择', layout: own, validate }: {
  name: string; label: string; options: readonly SettingsChoice[]; description?: ReactNode; placeholder?: string; layout?: InlineLayout;
  validate?: InlineCheck;
}) {
  const check = validate && ((value: unknown) => validate(typeof value === 'string' ? value : ''));
  const { group, id, helpId, error, layout = own ?? 'stack', status } = useField(name, { check, trim: false });
  const value = String(group.draft[name] ?? '');
  const known = options.some(option => option.value === value);
  const control = <select id={id} className="pf-inline-select" data-inline-name={name} value={known ? value : ''}
    disabled={group.readOnly} aria-invalid={error ? true : undefined} aria-label={layout === 'bare' ? label : undefined}
    aria-describedby={describedBy(helpId, error ? `${id}-error` : undefined)}
    onChange={event => { if (!group.saving) group.set(name, event.target.value); }}>
    {!known && <option value="" disabled>{value || placeholder}</option>}
    {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select>;
  return <FieldShell id={id} label={label} description={description} layout={layout} control={control} error={error} status={status} />;
}

/**
 * One text value edited in place (a single-field InlineGroup). No onSave shows it read only. `adding`: a value opened to
 * be entered (as InlineGroup's): × shows from the start, and Esc, × or leaving it calls onCancel.
 */
export function InlineField({ value, onSave, validate, layout = 'row', className, adding, onCancel, autoFocus, ...options }: TextOptions & {
  value: string; onSave?: (value: string) => Work; validate?: InlineCheck; className?: string;
  adding?: boolean; onCancel?: (left: boolean) => void; autoFocus?: boolean;
}) {
  return <InlineGroup single label={options.label} layout={layout} className={className} values={{ value }}
    adding={adding} onCancel={onCancel} autoFocus={autoFocus} onSave={onSave && (draft => onSave(String(draft.value)))}>
    <GroupField name="value" validate={validate} {...options} layout={layout} />
  </InlineGroup>;
}

/** A secret edited in place: 「已配置」 until a new value and Enter replace it; the field empties after the save. */
export function InlineSecret({ id, configured, onSave, validate, label, description, placeholder, layout = 'row', className, trim }: {
  id?: string; configured: boolean; onSave?: (value: string) => Work; validate?: InlineCheck; label: string; description?: ReactNode;
  placeholder?: string; layout?: InlineLayout; className?: string; trim?: boolean;
}) {
  return <InlineGroup single label={label} layout={layout} className={className} values={{ value: '' }}
    onSave={onSave && (draft => onSave(String(draft.value)))}>
    <GroupSecret id={id} name="value" configured={configured} validate={validate} label={label} description={description}
      placeholder={placeholder} layout={layout} trim={trim} />
  </InlineGroup>;
}

/**
 * A value applied on change (switch, select, radio, multi-select, or a custom control): it shows the new value while the
 * change saves, keeps it once saved, and on a refusal goes back to the saved value with the reason.
 */
export function useInstant<T>(value: T, onChange?: (next: T) => InstantWork) {
  const [shown, setShown] = useState<{ value: T; base: T }>();
  // Changes made while one saves wait their turn: quick clicks on a multi-select are all kept, the latest shows.
  const [queued, setQueued] = useState(0);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef(0);
  const prop = useRef(value);
  prop.current = value;
  const { phase, error, setError, commit } = useCommit();
  const current = shown && (queued > 0 || same(shown.base, value)) ? shown.value : value;
  useEffect(() => {
    if (queued === 0 && shown && !same(shown.base, value)) setShown(undefined);
  }, [queued, shown, value]);
  function change(next: T) {
    if (!onChange || same(next, current)) return;
    const ticket = ++latest.current;
    setShown({ value: next, base: value });
    setQueued(count => count + 1);
    chain.current = chain.current.then(async () => {
      const saved = await commit(() => onChange(next));
      if (ticket === latest.current) setShown(saved ? { value: next, base: prop.current } : undefined);
      setQueued(count => count - 1);
    });
  }
  return { value: current, phase, error, clearError: () => setError(''), change, enabled: Boolean(onChange) };
}

type InstantRow = { id?: string; label: string; description?: ReactNode; disabled?: boolean; layout?: 'row' | 'bare'; className?: string };

function InstantShell({ label, description, layout, className, phase, error, errorId, children }: InstantRow & {
  phase: InlinePhase; error: string; errorId?: string; children: ReactNode;
}) {
  const control = <span className="pf-inline-control pf-inline-instant">{children}<InlineStatus phase={phase} /></span>;
  if (layout === 'bare') return <>{control}<InlineError id={errorId} message={error} /></>;
  // The row's help runs under the label and the control (settings-view.css .pf-settings-row); a refusal under the row.
  return <>
    <label className={className ? `pf-settings-row pf-inline-row ${className}` : 'pf-settings-row pf-inline-row'}>
      <span className="pf-inline-label">{label}</span>
      {control}
      {description && <small className="pf-inline-description">{description}</small>}
    </label>
    <InlineError id={errorId} message={error} />
  </>;
}

/** A switch that applies on change. No onChange disables it. */
export function InlineSwitch({ checked, onChange, id: ownId, ...row }: InstantRow & { checked: boolean; onChange?: (checked: boolean) => Work }) {
  const instant = useInstant(checked, onChange);
  const id = useRowControlId(ownId);
  const helpId = useRowHelpId();
  const errorId = `${id}-error`;
  return <InstantShell {...row} phase={instant.phase} error={instant.error} errorId={errorId}>
    <input id={id} className="pf-settings-switch" type="checkbox" role="switch" checked={instant.value} disabled={row.disabled || !instant.enabled}
      aria-label={row.layout === 'bare' ? row.label : undefined} aria-invalid={instant.error ? true : undefined}
      aria-describedby={describedBy(helpId, instant.error ? errorId : undefined)}
      onChange={event => instant.change(event.target.checked)} />
  </InstantShell>;
}

/** A drop-down that applies on change. No onChange or no options disables it. */
export function InlineSelect({ value, options, onChange, placeholder = '未配置', id: ownId, ...row }: InstantRow & {
  value?: string; options: readonly SettingsChoice[]; onChange?: (value: string) => InstantWork; placeholder?: string;
}) {
  const instant = useInstant(value, onChange && ((next?: string) => onChange(next ?? '')));
  const id = useRowControlId(ownId);
  const helpId = useRowHelpId();
  const errorId = `${id}-error`;
  const known = options.some(option => option.value === instant.value);
  return <InstantShell {...row} phase={instant.phase} error={instant.error} errorId={errorId}>
    <select id={id} className="pf-inline-select" aria-label={row.label} value={known ? instant.value : ''}
      aria-invalid={instant.error ? true : undefined} aria-describedby={describedBy(helpId, instant.error ? errorId : undefined)}
      disabled={row.disabled || !instant.enabled || !options.length} onChange={event => instant.change(event.target.value)}>
      {!known && <option value="" disabled>{instant.value || placeholder}</option>}
      {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
    </select>
  </InstantShell>;
}

/** How long a slider rests after its last step before it writes: one write a drag, not one a step. */
const rangeRest = 300;

/**
 * A slider, as pi-web's 设置 sliders: its value shows beside it in px as it moves, and ↺ puts it back to reset, its
 * default (off while it is there). Arrow keys step it, Home and End go to its ends. It writes once it comes to rest
 * (rangeRest after the last step), so only that write shows the check; ↺ writes at once, and a slider taken away
 * before it rests still writes its last value. No onChange or no value disables it.
 */
export function InlineRange({ value, min, max, step, reset, onChange, id: ownId, ...row }: InstantRow & {
  value?: number; min: number; max: number; step: number; reset: number; onChange?: (value: number) => InstantWork;
}) {
  const instant = useInstant(value, onChange && ((next?: number) => onChange(next ?? min)));
  const id = useRowControlId(ownId);
  const helpId = useRowHelpId();
  const errorId = `${id}-error`;
  // The value while the slider has not come to rest, and the write waiting for it.
  const [moving, setMoving] = useState<number>();
  const rest = useRef<{ timer: ReturnType<typeof setTimeout>; value: number }>(undefined);
  const latest = useRef({ change: instant.change, onChange });
  latest.current = { change: instant.change, onChange };
  useEffect(() => () => {
    if (!rest.current) return;
    clearTimeout(rest.current.timer);
    void latest.current.onChange?.(rest.current.value);
  }, []);
  function settle(next: number, wait: number) {
    clearTimeout(rest.current?.timer);
    rest.current = undefined;
    if (!wait) {
      setMoving(undefined);
      instant.change(next);
      return;
    }
    setMoving(next);
    rest.current = { value: next, timer: setTimeout(() => {
      rest.current = undefined;
      setMoving(undefined);
      latest.current.change(next);
    }, wait) };
  }
  const shown = moving ?? instant.value ?? min;
  const off = row.disabled || !instant.enabled || instant.value === undefined;
  return <InstantShell {...row} phase={instant.phase} error={instant.error} errorId={errorId}>
    <input id={id} className="pf-inline-range" type="range" min={min} max={max} step={step} value={shown}
      style={{ '--at': `${(shown - min) / (max - min) * 100}%` } as CSSProperties}
      aria-label={row.label} aria-valuetext={`${shown} px`} aria-invalid={instant.error ? true : undefined}
      aria-describedby={describedBy(helpId, instant.error ? errorId : undefined)} disabled={off}
      onChange={event => settle(Number(event.target.value), rangeRest)} />
    <output className="pf-inline-range-value" htmlFor={id}>{instant.value === undefined ? '—' : `${shown} px`}</output>
    <button type="button" className="pf-inline-range-reset" aria-label={`重置${row.label}`} title={`恢复默认 ${reset} px`}
      disabled={off || shown === reset} onClick={() => settle(reset, 0)}><Icon name="reset" /></button>
  </InstantShell>;
}

/** Radio buttons that apply on change; `layout='bare'` keeps its name as aria-label and its status beside the options. */
export function InlineRadio({ label, value, options, onChange, disabled, description, className, layout = 'row' }: {
  label: string; value?: string; options: readonly SettingsChoice[]; onChange?: (value: string) => InstantWork; disabled?: boolean;
  description?: ReactNode; className?: string; layout?: 'row' | 'bare';
}) {
  const instant = useInstant(value, onChange && ((next?: string) => onChange(next ?? '')));
  const name = useId();
  const helpId = useRowHelpId();
  const errorId = `${name}-error`;
  const described = describedBy(helpId, instant.error ? errorId : undefined);
  const segments = <div className="pf-inline-segments">
    {options.map(option => <label key={option.value} data-checked={option.value === instant.value || undefined}>
      <input type="radio" name={name} value={option.value} checked={option.value === instant.value}
        onChange={() => instant.change(option.value)} />
      <span>{option.label}</span>
    </label>)}
  </div>;
  if (layout === 'bare') return <fieldset className={className ? `pf-inline-choice ${className}` : 'pf-inline-choice'}
    aria-label={label} aria-invalid={instant.error ? true : undefined} aria-describedby={described}
    disabled={disabled || !instant.enabled}>
    <span className="pf-inline-control pf-inline-instant">
      {segments}
      <InlineStatus phase={instant.phase} />
    </span>
    {description && <small className="pf-inline-description">{description}</small>}
    <InlineError id={errorId} message={instant.error} />
  </fieldset>;
  return <fieldset className={className ? `pf-inline-choice ${className}` : 'pf-inline-choice'}
    aria-invalid={instant.error ? true : undefined} aria-describedby={described} disabled={disabled || !instant.enabled}>
    <legend>{label}<InlineStatus phase={instant.phase} /></legend>
    {segments}
    {description && <small className="pf-inline-description">{description}</small>}
    <InlineError id={errorId} message={instant.error} />
  </fieldset>;
}

/**
 * Checkboxes that apply on each change (the next one waits for it; a refusal ticks back). onChange gets the whole
 * selection: a tick adds in the options' order, an untick keeps the rest's order. An option's label may carry more than
 * its name (a description, a note); `empty` shows without options.
 */
export function InlineChecks({ label, values, options, onChange, disabled, description, className, empty }: {
  label: string; values: readonly string[]; options: readonly { value: string; label: ReactNode; action?: ReactNode }[];
  onChange?: (values: readonly string[]) => Work; disabled?: boolean; description?: ReactNode; className?: string; empty?: ReactNode;
}) {
  const instant = useInstant<readonly string[]>(values, onChange);
  const helpId = useRowHelpId();
  const errorId = `${useId()}-error`;
  const locked = disabled || !instant.enabled;
  return <fieldset className={className ? `pf-inline-checks ${className}` : 'pf-inline-checks'}
    aria-invalid={instant.error ? true : undefined} aria-describedby={describedBy(helpId, instant.error ? errorId : undefined)}>
    <legend>{label}<InlineStatus phase={instant.phase} /></legend>
    <div className="pf-inline-check-options">
      {options.map(option => <div key={option.value} className="pf-inline-check-row">
        <label>
          <input type="checkbox" checked={instant.value.includes(option.value)} disabled={locked} onChange={event => instant.change(event.target.checked
            ? options.map(item => item.value).filter(item => item === option.value || instant.value.includes(item))
            : instant.value.filter(item => item !== option.value))} />
          {option.label}
        </label>
        {option.action}
      </div>)}
    </div>
    {!options.length && empty}
    {description && <small className="pf-inline-description">{description}</small>}
    <InlineError id={errorId} message={instant.error} />
  </fieldset>;
}

/**
 * 「＋ 添加…」 at a list's end: opens a blank InlineGroup in place (its children are the group's fields). Enter adds and
 * closes it; Esc or × closes it with the focus back on the button; focus leaving it drops it. `open`/`onOpenChange` let
 * the page open it (say from another button).
 */
export function InlineAdd<V extends Values>({ label, groupLabel, disabled, values, onSave, validate, hint, children, open: wanted,
  onOpenChange, className }: {
  /** The button's text after its ＋, e.g. 「添加 AIHub」. */
  label: string;
  groupLabel?: string;
  disabled?: boolean;
  /** The blank group's starting draft. */
  values: V;
  onSave: (draft: V) => Work;
  validate?: (draft: V) => string | undefined;
  hint?: string;
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
}) {
  const [own, setOwn] = useState(false);
  const refocus = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const open = wanted ?? own;
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    button.current?.focus();
  }, [open]);
  function show(next: boolean, focusButton = false) {
    refocus.current = !next && focusButton;
    setOwn(next);
    onOpenChange?.(next);
  }
  return <div className={className ? `pf-inline-add ${className}` : 'pf-inline-add'}>
    {open ? <InlineGroup adding autoFocus label={groupLabel ?? label} values={values} validate={validate} hint={hint}
      onSave={async draft => { await onSave(draft); show(false, true); }} onCancel={left => show(false, !left)}>
      {children}
    </InlineGroup> : <button ref={button} type="button" className="pf-inline-add-button" disabled={disabled} onClick={() => show(true)}>
      <Icon name="plus" />{label}</button>}
  </div>;
}
