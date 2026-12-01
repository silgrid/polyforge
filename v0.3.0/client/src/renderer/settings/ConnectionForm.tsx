import { useState } from 'react';
import type { FormEvent } from 'react';
import { Dialog, Field } from '../ui/index.ts';
import { Button, Select } from './ui.tsx';
import type { SettingsModelConnection } from './types.ts';

export type ConnectionProtocol = 'openai-completions' | 'anthropic-messages';
export type ConnectionDraft = { name: string; protocol: ConnectionProtocol; address: string; apiKey?: string };
export type ConnectionRef = { id: string; version: string };
export type EditableConnection = SettingsModelConnection & ConnectionRef & { protocol: ConnectionProtocol; hasApiKey: boolean };

export const protocolLabels: Record<ConnectionProtocol, string> = {
  'openai-completions': 'OpenAI 兼容（Pi）',
  'anthropic-messages': 'Anthropic 兼容网关（Claude Code）',
};

export function isEditableConnection(value: SettingsModelConnection): value is EditableConnection {
  const row = value as Partial<EditableConnection>;
  return row.authentication === 'third-party' && typeof row.version === 'string' && typeof row.hasApiKey === 'boolean' &&
    (row.protocol === 'openai-completions' || row.protocol === 'anthropic-messages');
}

/** Adds or edits a third-party connection in a dialog; closing it drops the input. A failed save stays open with its error. */
export function ConnectionForm({ current, defaultProtocol, workstation, disabled, pending, error, onSave, onCancel }: {
  current?: EditableConnection;
  defaultProtocol: ConnectionProtocol;
  workstation?: string;
  disabled: boolean;
  pending: boolean;
  error: string;
  onSave: (input: ConnectionDraft) => void;
  onCancel: () => void;
}) {
  const protocol = current?.protocol ?? defaultProtocol;
  const [address, setAddress] = useState(current?.address ?? '');
  const http = /^http:\/\//i.test(address.trim());
  const replacingKey = !!current && (!current.hasApiKey || address.trim().replace(/\/+$/, '') !== current.address);
  const keyRequired = !current || replacingKey;
  const pi = protocol === 'openai-completions';

  function submit(event: FormEvent<HTMLFormElement>) {
    if (disabled) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('name') ?? '').trim();
    const apiKey = String(fields.get('apiKey') ?? '').trim();
    onSave({ name, protocol, address: address.trim(), ...(apiKey ? { apiKey } : {}) });
  }

  return <Dialog title={current ? '编辑连接' : '添加第三方 API'} onClose={() => { if (!pending) onCancel(); }} onSubmit={submit} footer={<>
    <Button disabled={pending} onClick={onCancel}>取消</Button>
    <Button type="submit" kind="primary" disabled={disabled}>{current ? '保存连接' : '添加连接'}</Button>
  </>}>
    {workstation && <p className="pf-settings-muted">工作站 · {workstation}</p>}
    <Field label="显示名称"><input name="name" defaultValue={current?.name} required maxLength={60} placeholder="例如 团队网关" disabled={disabled} /></Field>
    <Field label="接口协议"><Select value={protocol} options={[{ value: protocol, label: protocolLabels[protocol] }]} /></Field>
    <Field label="接口地址" hint={http ? 'HTTP 会以明文传输 API Key 和会话内容。' : undefined}>
      <input name="address" type="url" required maxLength={1024} value={address} disabled={disabled}
        placeholder={pi ? 'https://gateway.example.com/v1' : 'https://gateway.example.com'} onChange={event => setAddress(event.target.value)} /></Field>
    {!pi && <p className="pf-settings-muted">设置写入 <code>settings.json</code>，此网关用于该工作站新启动的 Claude Code 会话。</p>}
    <Field label="API Key" hint={replacingKey ? '更换地址或补齐配置时须输入 API Key。' : current ? '留空保留现有 API Key。' : '仅用于此接口地址。'}>
      <input name="apiKey" type="password" autoComplete="new-password" maxLength={4096} disabled={disabled}
        placeholder={current?.hasApiKey && !replacingKey ? '已配置' : undefined} required={keyRequired} /></Field>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </Dialog>;
}
