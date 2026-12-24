import { useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Button, ConfirmDialog, Field, toast, useClosed } from '../../kit/ui/index.ts';
import { FoldRow, RemoveButton, reveal, ScrollList, SettingBlock, StatusBadge } from '@polyforge/ui/kit/components';
import { usePhone } from '../../kit/mobile-shell.ts';
import { effortLabel } from '@polyforge/contract';
import type { SettingsChoice } from '../../kit/settings/inline.tsx';
import './subagent-types.css';
import { object } from '@polyforge/contract';

/*
 * 设置 › Harness › Pi / Claude Code › 子代理 › 可用类型 (SA3; a tab of each Harness): the custom
 * subagent types Pi and Claude Code share, one Markdown file each in
 * the host's `<data root>/agents/` (packages/session/src/subagent-types.ts; format: pi-extensions/PROTOCOL.md §10).
 * The list comes with GET /api/settings/subagents (`types`); POST /api/settings/subagents/types saves
 * (`{action:'save', type, previous?}`) or deletes (`{action:'delete', name}`), answering the whole snapshot, or 400 with
 * `fields` (field → message) for a type that does not validate.
 */

export type TypeFields = {
  name?: string; description?: string; prompt?: string; model?: string;
  piTools?: string[] | null; claudeTools?: string[] | null; piModel?: string; piThinking?: string; claudeModel?: string; isolation?: string;
};
export type TypeItem = {
  file: string; name: string; valid: boolean; errors: string[]; fields: TypeFields;
  harnesses?: Partial<Record<'pi' | 'claude', { label: string; model: string }>>;
};
export type SubagentTypes = {
  dir: string; truncated: boolean; items: TypeItem[]; builtins: { name: string; description: string }[];
  tools: { pi: string[]; claude: string[] }; thinking: string[];
};
type FieldErrors = Partial<Record<keyof TypeFields, string>>;

export class TypeRefusal extends Error {
  readonly fields: FieldErrors;
  constructor(message: string, fields: FieldErrors) {
    super(message);
    this.fields = fields;
  }
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string');
const str = (value: unknown) => typeof value === 'string' ? value : undefined;

function readFields(value: unknown): TypeFields {
  const row = object(value) ?? {};
  const list = (item: unknown) => item === null ? null : strings(item) ? item : undefined;
  const fields: TypeFields = {};
  for (const key of ['name', 'description', 'prompt', 'model', 'piModel', 'piThinking', 'claudeModel', 'isolation'] as const) {
    if (str(row[key]) !== undefined) fields[key] = row[key] as string;
  }
  if (list(row.piTools) !== undefined) fields.piTools = list(row.piTools);
  if (list(row.claudeTools) !== undefined) fields.claudeTools = list(row.claudeTools);
  return fields;
}

/** The `types` of a snapshot; undefined for a host from before SA3 (or a shape this page cannot read). */
export function readSubagentTypes(value: unknown): SubagentTypes | undefined {
  const row = object(value);
  const tools = object(row?.tools);
  if (!row || typeof row.dir !== 'string' || !Array.isArray(row.items) || !Array.isArray(row.builtins) || !strings(tools?.pi) ||
      !strings(tools?.claude) || !strings(row.thinking)) return;
  const items: TypeItem[] = [];
  for (const raw of row.items) {
    const item = object(raw);
    if (!item || typeof item.file !== 'string' || typeof item.name !== 'string' || typeof item.valid !== 'boolean' || !strings(item.errors)) return;
    const harnesses: TypeItem['harnesses'] = {};
    for (const harness of ['pi', 'claude'] as const) {
      const entry = object(object(item.harnesses)?.[harness]);
      if (entry && typeof entry.label === 'string' && typeof entry.model === 'string') harnesses[harness] = { label: entry.label, model: entry.model };
    }
    items.push({ file: item.file, name: item.name, valid: item.valid, errors: item.errors, fields: readFields(item.fields), harnesses });
  }
  const builtins = row.builtins.map(object).filter(item => typeof item?.name === 'string' && typeof item.description === 'string')
    .map(item => ({ name: item!.name as string, description: item!.description as string }));
  return { dir: row.dir, truncated: row.truncated === true, items, builtins, tools: { pi: tools!.pi as string[], claude: tools!.claude as string[] }, thinking: row.thinking };
}

/** What a new type starts with on a harness's tab: that harness's read-only tools (those the host offers). */
const newTypeTools = { pi: ['read', 'grep', 'find', 'ls'], claude: ['Read', 'Grep', 'Glob'] } as const;

/**
 * The 可用类型 section's body on `harness`'s tab: the types it can use, a row each — the built-in ones (Pi's), the custom
 * ones, and every file that does not validate (it may be meant for either) — with 「＋ 新建类型」 at the
 * list's end; a type's name opens its form under it. One file serves both harnesses: editing it here edits it for the
 * other too. `save`: undefined while the list is read-only (disconnected, a host that may not write, or a phone).
 */
export function SubagentTypesSection({ types, harness, save }: {
  types: SubagentTypes; harness: 'pi' | 'claude';
  save?: (input: Record<string, unknown>) => Promise<void>;
}) {
  const builtins = harness === 'pi' ? types.builtins : [];
  const items = types.items.filter(item => !item.valid || item.harnesses?.[harness]);
  const tools = newTypeTools[harness].filter(tool => types.tools[harness].includes(tool));
  const phone = usePhone();
  // One type is open at a time, the new one ('') among them; one with changes stays open until it is saved or 取消.
  const [open, setOpen] = useState<readonly string[]>([]);
  const changed = useRef(new Set<string>());
  const fold = (id: string) => ({ open: open.includes(id), onToggle: () => setOpen(now =>
    [...now.filter(row => changed.current.has(row)), ...now.includes(id) ? [] : [id]]) });
  const form = (id: string) => ({ onChange: () => changed.current.add(id),
    onClose: () => { changed.current.delete(id); setOpen(now => now.filter(row => row !== id)); } });
  const creating = fold('');
  const [deleting, setDeleting] = useState<{ name: string; busy?: boolean; error?: string }>();
  // Whether the delete confirmation is still on screen: closing it never waits for the delete.
  const deletingShown = useRef(deleting);
  deletingShown.current = deleting;
  const closed = useClosed();
  const remove = async () => {
    if (!deleting || !save) return;
    const { name } = deleting;
    const shown = () => !closed.current && deletingShown.current?.name === name;
    setDeleting({ name, busy: true });
    try {
      await save({ action: 'delete', name });
      if (shown()) setDeleting(undefined);
      else toast(`类型 ${name} 已删除`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (shown()) setDeleting({ name, error: message });
      else toast(`删除类型 ${name} 出错：${message}`, { tone: 'error' });
    }
  };
  const named = (name: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(name);
  const empty = !items.length && <p className="pf-settings-muted">{types.items.length
    ? `还没有 ${harness === 'pi' ? 'Pi' : 'Claude Code'} 能用的自定义类型。` : '还没有自定义类型。'}</p>;
  const truncated = types.truncated && <p className="pf-settings-muted" role="note">目录里的文件超过 100 个，只列出前 100 个。</p>;
  if (phone) return <SettingBlock><div className="pf-subagent-types" data-testid="subagent-types">
    <ul className="pf-subagent-types-list">
      {builtins.map(item => <li key={`builtin-${item.name}`} className="pf-subagent-type" data-builtin="">
        <div className="pf-subagent-type-main">
          <span className="pf-subagent-type-name">{item.name}</span><span className="pf-subagent-type-badge">内置</span>
          <p className="pf-subagent-type-description">{item.description}</p>
        </div>
      </li>)}
      {items.map(item => <li key={item.file} className="pf-subagent-type" data-type={item.name} data-valid={item.valid ? 'true' : 'false'}>
        <div className="pf-subagent-type-main">
          <span className="pf-subagent-type-name">{item.name}</span>
          {item.valid ? Object.entries(item.harnesses ?? {}).map(([harness, entry]) =>
            <span key={harness} className="pf-subagent-type-badge" title={entry.model}>{entry.label} · {entry.model}</span>)
            : <span className="pf-subagent-type-badge" data-tone="error">无效</span>}
          {item.fields.description && <p className="pf-subagent-type-description">{item.fields.description}</p>}
          {!item.valid && <ul className="pf-subagent-type-errors" role="alert" aria-label={`${item.name} 的问题`}>
            {item.errors.map(error => <li key={error}>{error}</li>)}
          </ul>}
          <p className="pf-subagent-type-file"><code>{item.file.slice(item.file.lastIndexOf('/') + 1)}</code></p>
        </div>
      </li>)}
    </ul>
    {empty}{truncated}
  </div></SettingBlock>;
  return <div className="pf-types" data-testid="subagent-types">
    <ScrollList>
      {builtins.map(item => <FoldRow key={item.name} role="group" aria-label={item.name} name={item.name} note={item.description} control={<StatusBadge label="内置" />} />)}
      {items.map(item => {
        return <FoldRow key={item.file} {...fold(item.file)} role="group" aria-label={item.name} name={item.name} note={item.valid ? item.fields.description : item.errors.join(' ')}
          control={<>{!item.valid && <StatusBadge label="无效" tone="red" />}
            {save && <RemoveButton label={`删除类型 ${item.name}`} disabled={!named(item.name)} onClick={() => setDeleting({ name: item.name })} />}</>}>
          {save && <TypeEditor initial={{ model: 'inherit', ...item.fields, name: item.fields.name ?? item.name }} previous={named(item.name) ? item.name : undefined}
            types={types} {...form(item.file)} save={save} />}
        </FoldRow>;
      })}
      {(empty || truncated) && <SettingBlock>{empty}{truncated}</SettingBlock>}
    </ScrollList>
    {save && (creating.open ? <div ref={reveal}><TypeEditor initial={{ ...harness === 'pi' ? { piTools: tools } : { claudeTools: tools }, model: 'inherit' }} types={types}
      {...form('')} save={save} /></div>
      : <SettingBlock><button type="button" className="pf-set-link" onClick={creating.onToggle}>新建类型</button></SettingBlock>)}
  {deleting && <ConfirmDialog title={`删除类型 ${deleting.name}？`} danger busy={deleting.busy} confirmLabel="删除"
    message={<>删除 {deleting.name}.md，两个 Harness 都不能再用它。{deleting.error &&
      <span className="desktop-field-error" role="alert"> {deleting.error}</span>}</>}
    onConfirm={() => void remove()} onCancel={() => setDeleting(undefined)} />}
  </div>;
}

/**
 * 新建 / 编辑 a type, in place. Esc (the settings stay open) and 取消 close it at any time: a save under way goes on, and
 * a toast says how it ended; a save that ends with the editor open closes it.
 */
function TypeEditor({ initial, previous, types, onChange, onClose, save }: {
  initial: TypeFields; previous?: string; types: SubagentTypes;
  onChange(): void; onClose(): void; save(input: Record<string, unknown>): Promise<void>;
}) {
  const closed = useClosed();
  const [fields, setFields] = useState<TypeFields>(initial);
  const [claudeText, setClaudeText] = useState((initial.claudeTools ?? []).join(', '));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [failure, setFailure] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (patch: TypeFields) => {
    onChange();
    setFields(previous => ({ ...previous, ...patch }));
    // An error stays until its field changes.
    setErrors(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => !(key in patch))));
  };
  const forPi = fields.piTools !== null && fields.piTools !== undefined;
  const forClaude = fields.claudeTools !== null && fields.claudeTools !== undefined;
  const modelOptions: SettingsChoice[] = [
    { value: 'inherit', label: '跟随上面的「模型」' }, { value: 'parent', label: '父会话的模型' }, { value: 'default', label: '主机默认回退链' },
  ];
  if (fields.model && !modelOptions.some(option => option.value === fields.model)) modelOptions.push({ value: fields.model, label: fields.model });
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setFailure(undefined);
    const claudeTools = forClaude ? claudeText.split(',').map(tool => tool.trim()).filter(Boolean) : null;
    const type: Record<string, unknown> = {
      name: fields.name ?? '', description: fields.description ?? '', prompt: fields.prompt ?? '', model: fields.model ?? 'inherit',
      piTools: forPi ? fields.piTools : null, claudeTools,
      ...(forPi && fields.piModel?.trim() ? { piModel: fields.piModel.trim() } : {}),
      ...(forPi && fields.piThinking ? { piThinking: fields.piThinking } : {}),
      ...(forClaude && fields.claudeModel?.trim() ? { claudeModel: fields.claudeModel.trim() } : {}),
      ...(fields.isolation === 'worktree' ? { isolation: 'worktree' } : {}),
    };
    const label = String(type.name) || previous || '';
    try {
      await save({ action: 'save', type, ...(previous ? { previous } : {}) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (closed.current) {
        toast(`保存类型 ${label} 出错：${message}`, { tone: 'error' });
        return;
      }
      setErrors(error instanceof TypeRefusal ? error.fields : {});
      setFailure(message);
      setBusy(false);
      return;
    }
    if (closed.current) toast(`类型 ${label} 已保存`);
    else onClose();
  };
  return <form className="pf-set-block pf-subagent-type-editor" aria-label={previous ? `编辑类型 ${previous}` : '新建类型'} onSubmit={event => void submit(event)}
    onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    {failure && <p className="desktop-field-error" role="alert" data-testid="type-failure">{failure}</p>}
    <Field label="名称" error={errors.name}>
      <input value={fields.name ?? ''} onChange={event => set({ name: event.target.value })} maxLength={64} autoFocus={!previous} spellCheck={false} placeholder="小写字母、数字、连字符" />
    </Field>
    <Field label="说明" error={errors.description}>
      <input value={fields.description ?? ''} onChange={event => set({ description: event.target.value })} maxLength={1024} placeholder="什么时候用它，模型据此选择" />
    </Field>
    <Field label="系统提示词" error={errors.prompt}>
      <textarea value={fields.prompt ?? ''} onChange={event => set({ prompt: event.target.value })} rows={6} />
    </Field>
    <Field label="模型" error={errors.model}>
      <select value={fields.model ?? 'inherit'} onChange={event => set({ model: event.target.value })}>
        {modelOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </Field>
    <fieldset className="pf-subagent-type-harness">
      <legend><label><input type="checkbox" checked={forPi} onChange={event => set({ piTools: event.target.checked ? ['read', 'grep', 'find', 'ls'] : null })} /> 给 Pi 用</label></legend>
      {forPi && <>
        <div className="pf-subagent-type-tools" role="group" aria-label="Pi 工具">
          {types.tools.pi.map(tool => <label key={tool}><input type="checkbox" checked={fields.piTools!.includes(tool)}
            onChange={event => set({ piTools: event.target.checked ? [...fields.piTools!, tool] : fields.piTools!.filter(item => item !== tool) })} /> {tool}</label>)}
        </div>
        {errors.piTools && <p className="desktop-field-error" role="alert">{errors.piTools}</p>}
        <Field label="Pi 模型（可选）" error={errors.piModel}>
          <input value={fields.piModel ?? ''} onChange={event => set({ piModel: event.target.value })} spellCheck={false} placeholder="provider/模型 ID" />
        </Field>
        <Field label="Pi 思考档位（可选）" error={errors.piThinking}>
          <select value={fields.piThinking ?? ''} onChange={event => set({ piThinking: event.target.value || undefined })}>
            <option value="">默认</option>
            {types.thinking.map(level => <option key={level} value={level}>{effortLabel(level)}</option>)}
          </select>
        </Field>
      </>}
    </fieldset>
    <fieldset className="pf-subagent-type-harness">
      <legend><label><input type="checkbox" checked={forClaude} onChange={event => {
        set({ claudeTools: event.target.checked ? ['Read', 'Grep', 'Glob'] : null });
        if (event.target.checked && !claudeText.trim()) setClaudeText('Read, Grep, Glob');
      }} /> 给 Claude Code 用</label></legend>
      {forClaude && <>
        <Field label="Claude Code 工具" hint="逗号分隔；不能含 Agent、Task、Workflow。" error={errors.claudeTools}>
          <input value={claudeText} onChange={event => { setClaudeText(event.target.value); set({ claudeTools: [] }); }} spellCheck={false}
            placeholder={types.tools.claude.join(', ')} />
        </Field>
        <Field label="Claude Code 模型（可选）" error={errors.claudeModel}>
          <input value={fields.claudeModel ?? ''} onChange={event => set({ claudeModel: event.target.value })} spellCheck={false} placeholder="别名或模型 ID" />
        </Field>
      </>}
    </fieldset>
    {errors.isolation && <p className="desktop-field-error" role="alert">{errors.isolation}</p>}
    <label className="pf-subagent-type-isolation"><input type="checkbox" checked={fields.isolation === 'worktree'}
      onChange={event => set({ isolation: event.target.checked ? 'worktree' : undefined })} /> 在独立的 git worktree 中运行（Claude Code 与 Pi）</label>
    <div className="pf-settings-actions">
      <Button size="small" kind="primary" type="submit" disabled={busy} aria-busy={busy || undefined}>保存</Button>
      <Button size="small" onClick={onClose}>取消</Button>
    </div>
  </form>;
}
