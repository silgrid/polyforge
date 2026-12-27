import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { errorText } from '@polyforge/contract';
import { dateMinute } from '../../kit/format.ts';
import { ConfirmDialog, ErrorDetail, toast, useClosed } from '../../kit/ui/index.ts';
import { piKeyProviders, protocolLabels, protocols, providerLabel } from '../../kit/settings/connection-types.ts';
import type { ConnectionUse, ConnectionDraft, ConnectionEdit, ConnectionHarness, ConnectionModelPick, ConnectionProtocol, EditableConnection, ModelProbe,
  ModelProbeResult, SetModelsInput } from '../../kit/settings/connection-types.ts';
import { GroupField, GroupSecret, GroupSelect, InlineAdd, InlineGroup, useInlineGroup } from '../../kit/settings/inline.tsx';
import type { InlinePhase } from '../../kit/settings/inline.tsx';
import { AddRow, FoldRow, RemoveButton } from '../../kit/settings/rows.tsx';
import { usePhone } from '../../kit/mobile-shell.ts';
import { ModelPicker, pickOf } from '../../kit/model-picker.tsx';
import type { ProbeState } from '../../kit/model-picker.tsx';
import type { SettingsPiAuthorization } from '../../kit/settings/types.ts';
import { Button } from '../../kit/settings/ui.tsx';
import { SettingBlock, SettingRow } from '@polyforge/ui/kit/components';
import './connections.css';

const protocolOptions = protocols.map(value => ({ value, label: protocolLabels[value] }));
const nameCheck = (value: string) => !value ? '请输入显示名称。' : value.length > 60 ? '显示名称最多 60 个字符。' : undefined;
const addressCheck = (value: string) => /^https?:\/\/[^\s/?#]+/i.test(value) ? undefined : '请输入 HTTP(S) 接口地址。';
const keyCheck = (value: string) => value.length > 4096 || /\s/.test(value) ? '请输入有效的 API Key。' : undefined;
const sameAddress = (a: string, b?: string) => a.trim().replace(/\/+$/, '') === b;
const addressPlaceholder = (protocol: string) => protocol === 'anthropic-messages' ? 'https://gateway.example.com' : 'https://gateway.example.com/v1';

/** The protocol's address convention and the plain-HTTP warning under the address field. */
function AddressHint() {
  const { draft } = useInlineGroup<{ address: string; protocol: ConnectionProtocol }>();
  return <p className="pf-settings-muted pf-settings-connection-hint">
    {draft.protocol === 'anthropic-messages' ? 'Anthropic 的地址不含 /v1。' : '地址一般以 /v1 结尾。'}
    {/^http:\/\//i.test(draft.address.trim()) && ' HTTP 会以明文传输 API Key 和会话内容。'}
  </p>;
}

/** A row in a group that only reads: Claude Code's gateway speaks Anthropic Messages, nothing else. */
function FixedRow({ label, children }: { label: string; children: ReactNode }) {
  return <SettingRow label={label}><span className="pf-set-value">{children}</span></SettingRow>;
}

type ConnectionTest = { pending: boolean; error?: string; detail?: string; run?: () => void };

/**
 * A saved third-party connection edited in place, a block of its own: its name, protocol (Pi), address and key save as
 * one group. A new address needs the key again. 「测试连接」 asks the gateway with the saved key. 「删除连接」 sits at the
 * card's end and asks first; the host refuses while a model of it is in use (onRemove rejects with its reason). Its
 * confirmation closes at any time: the delete goes on; a refusal stays in the confirmation while it is
 * open (with `links` to where the model is used, S10), else comes as a toast. Esc or ×, never the card, closes it.
 */
export function ConnectionCard({ connection, harness, disabled, onEdit, onRemove, test, badge, use, links, fold }: {
  connection: EditableConnection;
  harness: ConnectionHarness;
  disabled: boolean;
  onEdit?: (edit: ConnectionEdit) => Promise<void>;
  onRemove?: () => Promise<void>;
  test: ConnectionTest;
  badge?: ReactNode;
  /** Claude Code's gateway beside its accounts (session/HarnessAccount.tsx). */
  use?: ConnectionUse;
  links?: (message?: string) => ReactNode;
  /** A desktop's row, its fields under it once open; a phone shows them all. */
  fold?: { open: boolean; onToggle: () => void };
}) {
  const { id, version, name, protocol, address = '', hasApiKey } = connection;
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const shown = useRef(false);
  shown.current = confirming;
  const closed = useClosed();
  function remove() {
    if (!onRemove || removing) return;
    setRemoving(true);
    setRemoveError('');
    // A success removes the card itself; only a refusal needs saying.
    onRemove().then(() => { if (!closed.current) setConfirming(false); }, failure => {
      if (closed.current || !shown.current) toast(`删除连接 ${name} 出错：${errorText(failure)}`, { tone: 'error' });
      else setRemoveError(errorText(failure));
    }).finally(() => { if (!closed.current) setRemoving(false); });
  }
  const ask = () => { setRemoveError(''); setConfirming(true); };
  const check = <Button size="small" disabled={!test.run || disabled || test.pending} onClick={test.run}>
    {test.pending ? '正在测试…' : '测试连接'}</Button>;
  const note = <div className="pf-settings-connection-note">{use?.note}</div>;
  const editor = <InlineGroup label={`编辑连接 ${name}`} values={{ name, protocol, address, apiKey: '' }}
      validate={draft => !sameAddress(draft.address, address) && !draft.apiKey ? '更换接口地址时请重新输入 API Key。'
        : !hasApiKey && !draft.apiKey ? '请输入 API Key。' : undefined}
      onSave={onEdit && !disabled ? draft => onEdit({ id, version, name: draft.name, protocol: draft.protocol, address: draft.address,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}) }) : undefined}>
      <SettingRow label="显示名称">
        <GroupField name="name" label="显示名称" layout="bare" maxLength={60} validate={nameCheck} />
      </SettingRow>
      {harness === 'pi' ? <SettingRow label="接口协议">
        <GroupSelect name="protocol" label="接口协议" layout="bare" options={protocolOptions} />
      </SettingRow> : <FixedRow label="接口协议">{protocolLabels['anthropic-messages']}</FixedRow>}
      <SettingRow label="接口地址">
        <GroupField name="address" label="接口地址" layout="bare" mono maxLength={1024} validate={addressCheck} />
      </SettingRow>
      <SettingRow label="API Key">
        <GroupSecret name="apiKey" label="API Key" layout="bare" configured={hasApiKey} validate={keyCheck}
          placeholder={hasApiKey ? '已配置' : '待配置'} />
      </SettingRow>
    </InlineGroup>;
  const title = <span className="pf-settings-harness-connection-name">
    {use ? <span className="pf-account-name"><strong>{name}</strong><small>· API 网关</small></span> : <strong>{name}</strong>}{use?.badge}{badge}</span>;
  return <section className={fold ? undefined : 'pf-settings-connection'} data-in-use={use?.badge ? true : undefined} aria-label={`连接 ${name}`}>
    {fold ? <FoldRow {...fold} name={use ? title : name} note={[address, connection.lastCheck && `最近测试：${dateMinute(connection.lastCheck)}`].filter(Boolean).join(' · ')} control={<>{!use && badge}{use?.action}{check}
      {onRemove && <RemoveButton label={`删除连接 ${name}`} disabled={disabled || removing} onClick={ask} />}</>}>{editor}</FoldRow> : <>
      <SettingRow label={title}>{use?.action}{check}</SettingRow>
      {note}
      {editor}
    </>}
    {fold && note}
    {!fold && connection.lastCheck && <SettingBlock><small className="pf-settings-muted">最近测试：{dateMinute(connection.lastCheck)}</small></SettingBlock>}
    {test.error && <SettingBlock><ErrorDetail className="pf-settings-error" detail={test.detail}>{test.error}</ErrorDetail></SettingBlock>}
    {onRemove && !fold && <div className="pf-settings-card-end">
      <Button size="small" kind="plain" aria-label={`删除连接 ${name}`} disabled={disabled || removing} onClick={ask}>删除连接</Button>
    </div>}
    {confirming && <ConfirmDialog title={`删除连接 ${name}？`} danger busy={removing} confirmLabel="删除"
      message={<>
        <ul className="pf-settings-confirm-points">{harness === 'pi'
          ? <><li>连接和它的模型都会删除。</li><li>仍被默认值、主机默认回退链或步骤使用时会被拒绝。</li></>
          : <><li>网关会从 Claude Code 的配置里删除。</li><li>正在用它的话，之后改用默认账号。</li></>}</ul>
        {removeError && <ErrorDetail className="pf-settings-error">{removeError}</ErrorDetail>}
        {/* Following a link leaves this card's page: the confirmation closes with it. */}
        {removeError && <div onClick={() => setConfirming(false)}>{links?.(removeError)}</div>}
      </>}
      onConfirm={remove} onCancel={() => setConfirming(false)} />}
  </section>;
}

type AddDraft = { name: string; protocol: ConnectionProtocol; address: string; apiKey: string; models: readonly ConnectionModelPick[] };
/** What a probe of a new connection sent, and the host's handle for its key (its add sends the handle, not the key again). */
type Probed = { address: string; apiKey: string; keyRef?: string };

/**
 * 「＋ 添加连接」: a third-party gateway — Pi's in any of its protocols, its models picked from the gateway's list;
 * Claude Code's one gateway. A preset provider's key is 「＋ 添加 API Key」 (AddProviderKey).
 */
export function AddConnection({ harness, disabled, onAdd, onProbe, onAdded }: {
  harness: ConnectionHarness;
  disabled: boolean;
  onAdd?: (draft: ConnectionDraft) => Promise<void>;
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>;
  /** A desktop picks the models once the connection is saved. */
  onAdded?: (name: string) => void;
}) {
  const phone = usePhone();
  const pi = harness === 'pi';
  const probed = useRef<Probed>(undefined);
  const values: AddDraft = { name: '', protocol: pi ? 'openai-completions' : 'anthropic-messages', address: '', apiKey: '', models: [] };
  const handle = (draft: AddDraft) => {
    const last = probed.current;
    return last?.keyRef && last.address === draft.address && last.apiKey === draft.apiKey ? last.keyRef : undefined;
  };

  async function save(draft: AddDraft) {
    if (!onAdd) throw new Error('当前无法添加连接。');
    const keyRef = handle(draft);
    try {
      await onAdd({ harness, name: draft.name, protocol: draft.protocol, address: draft.address, ...(keyRef ? { keyRef } : { apiKey: draft.apiKey }),
        ...(pi ? { models: draft.models } : {}) });
    } catch (failure) {
      // An expired handle: the next try sends the key itself.
      if (keyRef && probed.current) probed.current.keyRef = undefined;
      throw failure;
    }
    onAdded?.(draft.name);
  }

  if (!phone) return <AddRow label="添加连接" groupLabel={pi ? '添加连接' : '添加 Claude Code 网关'} values={values} disabled={disabled || !onAdd}
    validate={draft => !draft.apiKey ? '请输入 API Key。' : undefined} onSave={save}><LineFields pi={pi} /></AddRow>;
  return <InlineAdd label="添加连接" groupLabel={pi ? '添加连接' : '添加 Claude Code 网关'} values={values}
    disabled={disabled || !onAdd} className="pf-settings-connection-add"
    onOpenChange={open => { if (open) probed.current = undefined; }}
    validate={draft => !draft.apiKey ? '请输入 API Key。' : undefined}
    onSave={save}>
    <AddFields harness={harness} onProbe={onProbe} probed={probed} />
  </InlineAdd>;
}

function LineFields({ pi }: { pi: boolean }) {
  const { draft } = useInlineGroup<AddDraft>();
  return <>
    <GroupField name="name" label="显示名称" layout="bare" placeholder="名称" maxLength={60} validate={nameCheck} />
    {pi && <GroupSelect name="protocol" label="接口协议" layout="bare" options={protocolOptions} />}
    <GroupField name="address" label="接口地址" layout="bare" maxLength={1024} placeholder={addressPlaceholder(draft.protocol)} validate={addressCheck} />
    <GroupSecret name="apiKey" label="API Key" layout="bare" configured={false} placeholder="API Key" validate={keyCheck} />
    {/^http:\/\//i.test(draft.address.trim()) && <p className="pf-inline-error pf-settings-muted">HTTP 会以明文传输 API Key 和会话内容。</p>}
  </>;
}

function AddFields({ harness, onProbe, probed }: {
  harness: ConnectionHarness; onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>; probed: RefObject<Probed | undefined>;
}) {
  const { draft } = useInlineGroup<AddDraft>();
  const pi = harness === 'pi';
  return <div className="pf-settings-connection-fields">
    <GroupField name="name" label="显示名称" placeholder="例如 团队网关" maxLength={60} validate={nameCheck} />
    {pi ? <GroupSelect name="protocol" label="接口协议" options={protocolOptions} />
      : <p className="pf-settings-muted">协议 {protocolLabels['anthropic-messages']}；对之后新建的会话生效。</p>}
    <GroupField name="address" label="接口地址" mono maxLength={1024} placeholder={addressPlaceholder(draft.protocol)} validate={addressCheck} />
    <AddressHint />
    <GroupSecret name="apiKey" label="API Key" configured={false} placeholder="仅用于此接口地址" validate={keyCheck} />
    {pi && <NewConnectionModels onProbe={onProbe} probed={probed} />}
  </div>;
}

type KeyDraft = { provider: string; providerKey: string };

/**
 * 「＋ 添加 API Key」 at the end of Pi's authorizations (S9): a provider Pi presets (its address and protocol) needs only
 * its key, written into Pi's auth.json. A provider authorized another way (OAuth) stays in Pi.
 */
export function AddProviderKey({ disabled, authorizations, onSave }: {
  disabled: boolean; authorizations?: readonly SettingsPiAuthorization[];
  onSave?: (input: { provider: string; apiKey: string }) => Promise<void>;
}) {
  const blocked = (provider: string) => authorizations?.some(row => row.provider === provider && row.method !== 'api-key');
  const phone = usePhone();
  const Add: typeof InlineAdd = phone ? InlineAdd : AddRow;
  return <Add<KeyDraft> label="添加 API Key" values={{ provider: '', providerKey: '' }} disabled={disabled || !onSave}
    className="pf-settings-connection-add"
    validate={draft => !draft.provider ? '请选择预设服务商。' : blocked(draft.provider) ? '此服务商已用其他方式授权，请在 Pi 中管理。'
      : !draft.providerKey ? '请输入 API Key。' : undefined}
    onSave={async draft => {
      if (!onSave) throw new Error('当前无法保存 API Key。');
      await onSave({ provider: draft.provider, apiKey: draft.providerKey });
    }}>
    {phone ? <div className="pf-settings-connection-fields"><ProviderKeyFields authorizations={authorizations} /></div>
      : <ProviderKeyFields authorizations={authorizations} layout="bare" />}
  </Add>;
}

function ProviderKeyFields({ authorizations, layout }: { authorizations?: readonly SettingsPiAuthorization[]; layout?: 'bare' }) {
  const { draft } = useInlineGroup<KeyDraft>();
  const existing = authorizations?.find(row => row.provider === draft.provider);
  const options = piKeyProviders.map(option => {
    const method = authorizations?.find(row => row.provider === option.value)?.method;
    return method && method !== 'api-key' ? { ...option, label: `${option.label}（已用其他方式授权）` } : option;
  });
  return <>
    {!layout && <p className="pf-settings-muted">地址和协议由 Pi 预设，只需填写 API Key。</p>}
    <GroupSelect name="provider" layout={layout} label="预设服务商" options={options} placeholder="选择服务商" />
    <GroupSecret name="providerKey" label="API Key" layout={layout} configured={false} validate={keyCheck}
      placeholder={!layout ? '保存后不再显示' : existing?.method === 'api-key' ? '替换现有 API Key' : 'API Key'}
      description={existing?.method === 'api-key' ? `保存后替换现有 ${providerLabel(draft.provider)} API Key。` : undefined} />
  </>;
}

/** The new connection's models: picked from the list the host reads with the typed address and key, or typed by hand. */
function NewConnectionModels({ onProbe, probed }: {
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>; probed: RefObject<Probed | undefined>;
}) {
  const { draft, set } = useInlineGroup<AddDraft>();
  const [state, setState] = useState<ProbeState>({ status: 'idle' });
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const listed = state.status === 'done' ? state.models : [];
  const ready = !addressCheck(draft.address.trim()) && Boolean(draft.apiKey.trim());

  function probe() {
    if (!onProbe || !ready) return;
    const input = { protocol: draft.protocol, address: draft.address.trim(), apiKey: draft.apiKey.trim() };
    setState({ status: 'loading' });
    onProbe(input).then(result => {
      probed.current = { address: input.address, apiKey: input.apiKey, keyRef: result.keyRef };
      if (live.current) setState({ status: 'done', models: result.models });
    }, failure => { if (live.current) setState({ status: 'failed', reason: errorText(failure) }); });
  }

  return <ModelPicker label="选择模型" state={state} selected={draft.models.map(model => model.id)} probeDisabled={!ready || !onProbe}
    onProbe={onProbe && probe} onToggle={(id, checked) => set('models', checked
      ? [...draft.models.filter(model => model.id !== id), pickOf(id, listed)] : draft.models.filter(model => model.id !== id))} />;
}

/**
 * A saved Pi connection's models from its gateway's list (the host reads it with the saved key): each check adds a
 * model, each uncheck removes it, at once. Changes made while one saves go out together after it.
 */
export function ConnectionModelPicker({ connection, onProbe, onSetModels, onSaved, disabled, links }: {
  connection: EditableConnection;
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>;
  onSetModels?: (input: SetModelsInput) => void | Promise<void>;
  /** After each saved change (its ✓ shows here). */
  onSaved: () => void;
  disabled: boolean;
  /** The jumps under a refusal because a model is in use (S10). */
  links?: (message?: string) => ReactNode;
}) {
  const [state, setState] = useState<ProbeState>(onProbe ? { status: 'loading' } : { status: 'failed', reason: '主机不支持读取模型列表。' });
  const [desired, setDesired] = useState<ReadonlySet<string>>();
  const [phase, setPhase] = useState<InlinePhase>('idle');
  const [error, setError] = useState('');
  const sentAt = useRef<string>(undefined);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  const saved = (connection.models ?? []).map(model => model.id);
  const savedKey = saved.join('\n');
  const listed = state.status === 'done' ? state.models : [];

  function probe() {
    if (!onProbe) return;
    setState({ status: 'loading' });
    onProbe({ id: connection.id, version: connection.version }).then(result => {
      if (live.current) setState({ status: 'done', models: result.models });
    }, failure => { if (live.current) setState({ status: 'failed', reason: errorText(failure) }); });
  }
  useEffect(probe, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!desired || phase === 'saving' || !onSetModels) return;
    const current = new Set(saved);
    const add = [...desired].filter(id => !current.has(id));
    const remove = saved.filter(id => !desired.has(id));
    if (!add.length && !remove.length) return setDesired(undefined);
    // One write per saved version: the next waits for the host's reply to the last.
    if (sentAt.current === connection.version) return;
    sentAt.current = connection.version;
    setPhase('saving');
    setError('');
    Promise.resolve().then(() => onSetModels({ id: connection.id, version: connection.version, ...(add.length ? { add: add.map(id => pickOf(id, listed)) } : {}),
      ...(remove.length ? { remove } : {}) })).then(() => {
      if (!live.current) return;
      setPhase('saved');
      setTimeout(() => { if (live.current) setPhase(now => now === 'saved' ? 'idle' : now); }, 1600);
      onSaved();
    }, failure => {
      if (!live.current) return;
      sentAt.current = undefined;
      setPhase('idle');
      setDesired(undefined);
      setError(errorText(failure));
    });
  }, [desired, phase, connection.version, savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = desired ? [...desired] : saved;
  return <>
    <ModelPicker label={`${connection.name} · 选择模型`} state={state} selected={selected} disabled={disabled || !onSetModels}
      phase={phase} error={error} onProbe={onProbe && probe}
      onToggle={(id, checked) => {
        setError('');
        setDesired(previous => {
          const next = new Set(previous ?? saved);
          if (checked) next.add(id); else next.delete(id);
          return next;
        });
      }} />
    {error && links?.(error)}
  </>;
}
