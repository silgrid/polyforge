import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { errorText } from '../../shared/contract.ts';
import { dateMinute } from '../format.ts';
import { ConfirmDialog, ErrorDetail, toast, useClosed } from '../ui/index.ts';
import { piKeyProviders, protocolLabels, protocols, providerLabel } from './connection-types.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionHarness, ConnectionModelPick, ConnectionProtocol, EditableConnection, ModelProbe,
  ModelProbeResult, SetModelsInput } from './connection-types.ts';
import { GroupField, GroupSecret, GroupSelect, InlineAdd, InlineGroup, useInlineGroup } from './inline.tsx';
import type { InlinePhase } from './inline.tsx';
import { ModelPicker, pickOf } from './ModelPicker.tsx';
import type { ProbeState } from './ModelPicker.tsx';
import type { SettingsPiAuthorization } from './types.ts';
import { Button } from './ui.tsx';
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

/** Pi's restricted permission profiles run only Chat Completions connections (adapters/pi-restricted.ts): said where the protocol is picked. */
function RestrictedNote() {
  const { draft } = useInlineGroup<{ protocol: ConnectionProtocol }>();
  return draft.protocol === 'openai-completions' ? null : <p className="pf-settings-muted pf-settings-connection-hint" role="note">
    隔离权限（项目内隔离、只读隔离）只支持 Chat Completions 协议。</p>;
}

/** A row in a group that only reads: Claude Code's gateway speaks Anthropic Messages, nothing else. */
function FixedRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="pf-settings-row pf-inline-row"><span className="pf-inline-label">{label}</span><span className="pf-inline-cell">{children}</span></div>;
}

type ConnectionTest = { pending: boolean; error?: string; detail?: string; run?: () => void };

/**
 * A saved third-party connection edited in place, a card of its own: its name, protocol (Pi), address and key save as
 * one group. A new address needs the key again. 「测试连接」 asks the gateway with the saved key. 「删除连接」 sits at the
 * card's end and asks first; the host refuses while a model of it is in use (onRemove rejects with its reason). Its
 * confirmation closes at any time (owner 12-03): the delete goes on; a refusal stays in the confirmation while it is
 * open (with `links` to where the model is used, S10), else comes as a toast. Esc or ×, never the card, closes it.
 */
export function ConnectionCard({ connection, harness, disabled, onEdit, onRemove, test, badge, links }: {
  connection: EditableConnection;
  harness: ConnectionHarness;
  disabled: boolean;
  onEdit?: (edit: ConnectionEdit) => Promise<void>;
  onRemove?: () => Promise<void>;
  test: ConnectionTest;
  badge?: ReactNode;
  links?: (message?: string) => ReactNode;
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
  return <section className="pf-settings-card pf-settings-connection" aria-label={`连接 ${name}`}>
    <div className="pf-settings-connection-head">
      <div className="pf-settings-grow pf-settings-harness-connection-name"><strong>{name}</strong>{badge}</div>
      <Button size="small" disabled={!test.run || disabled || test.pending} onClick={test.run}>
        {test.pending ? '正在测试…' : '测试连接'}</Button>
    </div>
    <InlineGroup label={`编辑连接 ${name}`} values={{ name, protocol, address, apiKey: '' }}
      validate={draft => !sameAddress(draft.address, address) && !draft.apiKey ? '更换接口地址时请重新输入 API Key。'
        : !hasApiKey && !draft.apiKey ? '请输入 API Key。' : undefined}
      onSave={onEdit && !disabled ? draft => onEdit({ id, version, name: draft.name, protocol: draft.protocol, address: draft.address,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}) }) : undefined}>
      <GroupField name="name" label="显示名称" layout="row" maxLength={60} validate={nameCheck} />
      {harness === 'pi' ? <><GroupSelect name="protocol" label="接口协议" layout="row" options={protocolOptions} /><RestrictedNote /></>
        : <FixedRow label="接口协议">{protocolLabels['anthropic-messages']}</FixedRow>}
      <GroupField name="address" label="接口地址" layout="row" mono maxLength={1024} validate={addressCheck} />
      <GroupSecret name="apiKey" label="API Key" layout="row" configured={hasApiKey} validate={keyCheck}
        placeholder={hasApiKey ? '已配置' : '待配置'} />
    </InlineGroup>
    {connection.lastCheck && <small>最近测试：{dateMinute(connection.lastCheck)}</small>}
    {test.error && <ErrorDetail className="pf-settings-error" detail={test.detail}>{test.error}</ErrorDetail>}
    {onRemove && <div className="pf-settings-card-end">
      <Button size="small" kind="plain" aria-label={`删除连接 ${name}`} disabled={disabled || removing}
        onClick={() => { setRemoveError(''); setConfirming(true); }}>删除连接</Button>
    </div>}
    {confirming && <ConfirmDialog title={`删除连接 ${name}？`} danger busy={removing} confirmLabel="删除"
      message={<>
        <ul className="pf-settings-confirm-points">{harness === 'pi'
          ? <><li>连接和它的模型都会删除。</li><li>仍被默认值、主机默认回退链或步骤使用时会被拒绝。</li></>
          : <><li>网关会从 Claude Code 的配置里删除。</li><li>之后 Claude Code 改用此主机上的登录。</li></>}</ul>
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
export function AddConnection({ harness, disabled, onAdd, onProbe }: {
  harness: ConnectionHarness;
  disabled: boolean;
  onAdd?: (draft: ConnectionDraft) => Promise<void>;
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>;
}) {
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
  }

  return <InlineAdd label="添加连接" groupLabel={pi ? '添加连接' : '添加 Claude Code 网关'} values={values}
    disabled={disabled || !onAdd} className="pf-settings-connection-add"
    onOpenChange={open => { if (open) probed.current = undefined; }}
    validate={draft => !draft.apiKey ? '请输入 API Key。' : undefined}
    onSave={save}>
    <AddFields harness={harness} onProbe={onProbe} probed={probed} />
  </InlineAdd>;
}

function AddFields({ harness, onProbe, probed }: {
  harness: ConnectionHarness; onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>; probed: RefObject<Probed | undefined>;
}) {
  const { draft } = useInlineGroup<AddDraft>();
  const pi = harness === 'pi';
  return <div className="pf-settings-connection-fields">
    <GroupField name="name" label="显示名称" placeholder="例如 团队网关" maxLength={60} validate={nameCheck} />
    {pi ? <><GroupSelect name="protocol" label="接口协议" options={protocolOptions} /><RestrictedNote /></>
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
  return <InlineAdd<KeyDraft> label="添加 API Key" values={{ provider: '', providerKey: '' }} disabled={disabled || !onSave}
    className="pf-settings-connection-add"
    validate={draft => !draft.provider ? '请选择预设服务商。' : blocked(draft.provider) ? '此服务商已用其他方式授权，请在 Pi 中管理。'
      : !draft.providerKey ? '请输入 API Key。' : undefined}
    onSave={async draft => {
      if (!onSave) throw new Error('当前无法保存 API Key。');
      await onSave({ provider: draft.provider, apiKey: draft.providerKey });
    }}>
    <div className="pf-settings-connection-fields"><ProviderKeyFields authorizations={authorizations} /></div>
  </InlineAdd>;
}

function ProviderKeyFields({ authorizations }: { authorizations?: readonly SettingsPiAuthorization[] }) {
  const { draft } = useInlineGroup<KeyDraft>();
  const existing = authorizations?.find(row => row.provider === draft.provider);
  const options = piKeyProviders.map(option => {
    const method = authorizations?.find(row => row.provider === option.value)?.method;
    return method && method !== 'api-key' ? { ...option, label: `${option.label}（已用其他方式授权）` } : option;
  });
  return <>
    <p className="pf-settings-muted">地址和协议由 Pi 预设，只需填写 API Key。</p>
    <GroupSelect name="provider" label="预设服务商" options={options} placeholder="选择服务商" />
    <GroupSecret name="providerKey" label="API Key" configured={false} placeholder="保存后不再显示" validate={keyCheck}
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
