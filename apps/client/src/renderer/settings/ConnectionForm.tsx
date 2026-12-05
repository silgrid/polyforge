import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { errorText } from '../../shared/contract.ts';
import { ConfirmDialog, toast, useClosed } from '../ui/index.ts';
import { piKeyProviders, protocolLabels, protocols, providerLabel } from './connection-types.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionHarness, ConnectionModelPick, ConnectionProtocol, EditableConnection, ModelProbe,
  ModelProbeResult, SetModelsInput } from './connection-types.ts';
import { GroupField, GroupSecret, GroupSelect, InlineAdd, InlineGroup, useInlineGroup } from './inline.tsx';
import type { InlinePhase } from './inline.tsx';
import { ModelPicker, pickOf } from './ModelPicker.tsx';
import type { ProbeState } from './ModelPicker.tsx';
import type { SettingsPiAuthorization } from './types.ts';
import { Button, Icon } from './ui.tsx';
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
    受限模式（项目内授权、只读）只支持 OpenAI Chat Completions 协议的连接。</p>;
}

/** A row in a group that only reads: Claude Code's gateway speaks Anthropic Messages, nothing else. */
function FixedRow({ label, children }: { label: string; children: ReactNode }) {
  return <div className="pf-settings-row pf-inline-row"><span className="pf-inline-label">{label}</span><span className="pf-inline-cell">{children}</span></div>;
}

type ConnectionTest = { pending: boolean; error?: string; run?: () => void };

/**
 * A saved third-party connection edited in place: its name, protocol (Pi), address and key save as one group. A new
 * address needs the key again. 「核验配置」 asks the gateway with the saved key; 「删除」 asks first, and the host refuses
 * while a model of it is in use (onRemove rejects with its reason). Its confirmation closes at any time (owner 12-03):
 * the delete goes on; its refusal shows on the card, or in a toast once the card is gone.
 */
export function ConnectionCard({ connection, harness, disabled, onEdit, onRemove, test, badge }: {
  connection: EditableConnection;
  harness: ConnectionHarness;
  disabled: boolean;
  onEdit?: (edit: ConnectionEdit) => Promise<void>;
  onRemove?: () => Promise<void>;
  test: ConnectionTest;
  badge?: ReactNode;
}) {
  const { id, version, name, protocol, address = '', hasApiKey } = connection;
  const [confirming, setConfirming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const closed = useClosed();
  function remove() {
    if (!onRemove || removing) return;
    setRemoving(true);
    setRemoveError('');
    // A success removes the card itself (and says so in the settings footer); only a refusal needs saying here.
    onRemove().catch(failure => {
      if (closed.current) toast(`删除连接 ${name} 出错：${errorText(failure)}`, { tone: 'error' });
      else setRemoveError(errorText(failure));
    }).finally(() => {
      setRemoving(false);
      setConfirming(false);
    });
  }
  return <section className="pf-settings-connection" aria-label={`连接 ${name}`}>
    <div className="pf-settings-connection-head">
      <div className="pf-settings-grow pf-settings-harness-connection-name">{name}{badge}</div>
      <Button icon={<Icon name="refresh" />} disabled={!test.run || disabled || test.pending} onClick={test.run}>
        {test.pending ? '正在核验…' : '核验配置'}</Button>
      {onRemove && <Button aria-label={`删除连接 ${name}`} disabled={disabled || removing}
        onClick={() => { setRemoveError(''); setConfirming(true); }}>删除</Button>}
    </div>
    <InlineGroup label={`编辑连接 ${name}`} values={{ name, protocol, address, apiKey: '' }}
      validate={draft => !sameAddress(draft.address, address) && !draft.apiKey ? '更换接口地址时请重新输入 API Key。'
        : !hasApiKey && !draft.apiKey ? '请输入 API Key。' : undefined}
      onSave={onEdit && !disabled ? draft => onEdit({ id, version, name: draft.name, protocol: draft.protocol, address: draft.address,
        ...(draft.apiKey ? { apiKey: draft.apiKey } : {}) }) : undefined}>
      <GroupField name="name" label="显示名称" layout="row" maxLength={60} validate={nameCheck} />
      {harness === 'pi' ? <><GroupSelect name="protocol" label="接口协议" layout="row" options={protocolOptions} /><RestrictedNote /></>
        : <FixedRow label="接口协议">{protocolLabels['anthropic-messages']} · <code>settings.json</code></FixedRow>}
      <GroupField name="address" label="接口地址" layout="row" mono maxLength={1024} validate={addressCheck} />
      <GroupSecret name="apiKey" label="API Key" layout="row" configured={hasApiKey} validate={keyCheck}
        placeholder={hasApiKey ? '已配置' : '待配置'} />
    </InlineGroup>
    {connection.lastCheck && <small>最近核验：{new Date(connection.lastCheck).toLocaleString('zh-CN')}</small>}
    {test.error && <p className="pf-settings-error" role="alert">{test.error}</p>}
    {removeError && <p className="pf-settings-error" role="alert">{removeError}</p>}
    {confirming && <ConfirmDialog title={`删除连接 ${name}？`} danger busy={removing} confirmLabel="删除"
      message={harness === 'pi' ? '从 Pi 的 models.json 删除此连接和它的模型。新会话默认值、能力档或工作流步骤仍用到其中的模型时，主机会拒绝删除。'
        : '从 Claude Code 的 settings.json 删除此网关；之后 Claude Code 用本机登录。'}
      onConfirm={remove} onCancel={() => setConfirming(false)} />}
  </section>;
}

type AddDraft = {
  kind: 'third-party' | 'provider-key'; name: string; protocol: ConnectionProtocol; address: string; apiKey: string;
  models: readonly ConnectionModelPick[]; provider: string; providerKey: string;
};
/** What a probe of a new connection sent, and the host's handle for its key (its add sends the handle, not the key again). */
type Probed = { address: string; apiKey: string; keyRef?: string };

/**
 * 「＋ 添加连接」: Pi has two kinds, as tabs inside the one form (第三方 API, 预设服务商 API Key); Claude Code has its
 * gateway only. A Pi third-party connection picks its models from the gateway's list.
 */
export function AddConnection({ harness, disabled, authorizations, onAdd, onSetProviderKey, onProbe }: {
  harness: ConnectionHarness;
  disabled: boolean;
  authorizations?: readonly SettingsPiAuthorization[];
  onAdd?: (draft: ConnectionDraft) => Promise<void>;
  onSetProviderKey?: (input: { provider: string; apiKey: string }) => Promise<void>;
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>;
}) {
  const pi = harness === 'pi';
  const probed = useRef<Probed>(undefined);
  const values: AddDraft = { kind: onAdd ? 'third-party' : 'provider-key', name: '', protocol: pi ? 'openai-completions' : 'anthropic-messages',
    address: '', apiKey: '', models: [], provider: '', providerKey: '' };
  const handle = (draft: AddDraft) => {
    const last = probed.current;
    return last?.keyRef && last.address === draft.address && last.apiKey === draft.apiKey ? last.keyRef : undefined;
  };
  const blocked = (provider: string) => authorizations?.some(row => row.provider === provider && row.method !== 'api-key');

  async function save(draft: AddDraft) {
    if (draft.kind === 'provider-key') {
      if (!onSetProviderKey) throw new Error('当前无法保存 API Key。');
      return onSetProviderKey({ provider: draft.provider, apiKey: draft.providerKey });
    }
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
    disabled={disabled || !(onAdd || (pi && onSetProviderKey))} className="pf-settings-connection-add"
    onOpenChange={open => { if (open) probed.current = undefined; }}
    validate={draft => draft.kind === 'provider-key'
      ? !draft.provider ? '请选择预设服务商。' : blocked(draft.provider) ? '此服务商已用其他方式授权，请在 Pi 中管理。'
        : !draft.providerKey ? '请输入 API Key。' : undefined
      : !draft.apiKey ? '请输入 API Key。' : undefined}
    onSave={save}>
    {pi && <KindTabs thirdParty={Boolean(onAdd)} providerKey={Boolean(onSetProviderKey)} />}
    <AddFields harness={harness} authorizations={authorizations} onProbe={onProbe} probed={probed} />
  </InlineAdd>;
}

function KindTabs({ thirdParty, providerKey }: { thirdParty: boolean; providerKey: boolean }) {
  const { draft, set } = useInlineGroup<AddDraft>();
  const tabs = [['third-party', '第三方 API', thirdParty], ['provider-key', '预设服务商 API Key', providerKey]] as const;
  return <div className="pf-settings-tabs" role="tablist" aria-label="连接方式">
    {tabs.map(([kind, label, enabled]) => <button key={kind} type="button" role="tab" aria-selected={draft.kind === kind}
      disabled={!enabled} onClick={() => set('kind', kind)}>{label}</button>)}
  </div>;
}

function AddFields({ harness, authorizations, onProbe, probed }: {
  harness: ConnectionHarness; authorizations?: readonly SettingsPiAuthorization[];
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>; probed: RefObject<Probed | undefined>;
}) {
  const { draft } = useInlineGroup<AddDraft>();
  if (draft.kind === 'provider-key') return <div role="tabpanel" aria-label="预设服务商 API Key" className="pf-settings-connection-fields">
    <ProviderKeyFields authorizations={authorizations} />
  </div>;
  const pi = harness === 'pi';
  return <div role={pi ? 'tabpanel' : undefined} aria-label={pi ? '第三方 API' : undefined} className="pf-settings-connection-fields">
    <GroupField name="name" label="显示名称" placeholder="例如 团队网关" maxLength={60} validate={nameCheck} />
    {pi ? <><GroupSelect name="protocol" label="接口协议" options={protocolOptions} /><RestrictedNote /></>
      : <p className="pf-settings-muted">接口协议 · {protocolLabels['anthropic-messages']}；此网关用于之后新建的 Claude Code 会话。</p>}
    <GroupField name="address" label="接口地址" mono maxLength={1024} placeholder={addressPlaceholder(draft.protocol)} validate={addressCheck} />
    <AddressHint />
    <GroupSecret name="apiKey" label="API Key" configured={false} placeholder="仅用于此接口地址" validate={keyCheck} />
    {pi && <NewConnectionModels onProbe={onProbe} probed={probed} />}
  </div>;
}

function ProviderKeyFields({ authorizations }: { authorizations?: readonly SettingsPiAuthorization[] }) {
  const { draft } = useInlineGroup<AddDraft>();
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
export function ConnectionModelPicker({ connection, onProbe, onSetModels, onSaved, disabled }: {
  connection: EditableConnection;
  onProbe?: (input: ModelProbe) => Promise<ModelProbeResult>;
  onSetModels?: (input: SetModelsInput) => void | Promise<void>;
  onSaved: (message: string) => void;
  disabled: boolean;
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
      onSaved(add.length && remove.length ? '模型已更新' : add.length ? '模型已添加' : '模型已移除');
    }, failure => {
      if (!live.current) return;
      sentAt.current = undefined;
      setPhase('idle');
      setDesired(undefined);
      setError(errorText(failure));
    });
  }, [desired, phase, connection.version, savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const selected = desired ? [...desired] : saved;
  return <ModelPicker label={`${connection.name} · 选择模型`} state={state} selected={selected} disabled={disabled || !onSetModels}
    phase={phase} error={error} onProbe={onProbe && probe}
    onToggle={(id, checked) => {
      setError('');
      setDesired(previous => {
        const next = new Set(previous ?? saved);
        if (checked) next.add(id); else next.delete(id);
        return next;
      });
    }} />;
}
