import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { useSettingsDraft } from './feedback.tsx';
import { Button, PageHead, Select } from './ui.tsx';
import type { SettingsModelConnection } from './types.ts';
import './settings-connections.css';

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
  const [edited, setEdited] = useState(false);
  useSettingsDraft(edited || address !== (current?.address ?? '') ? (current ? '连接草稿尚未保存' : '新连接尚未添加') : undefined, onCancel);
  const http = /^http:\/\//i.test(address.trim());
  const keyId = useId();
  const keyHint = `${keyId}-hint`;
  const replacingKey = !!current && (!current.hasApiKey || address.trim().replace(/\/+$/, '') !== current.address);
  const keyRequired = !current || replacingKey;
  const pi = protocol === 'openai-completions';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('name') ?? '').trim();
    const apiKey = String(fields.get('apiKey') ?? '').trim();
    onSave({ name, protocol, address: address.trim(), ...(apiKey ? { apiKey } : {}) });
  }

  return <section className="pf-settings-connection-editor" aria-label={current ? '编辑连接' : '添加第三方 API'}>
    <PageHead title={current ? '编辑连接' : '添加第三方 API'} description={workstation} />
    <form onSubmit={submit} onInput={event => {
      const fields = new FormData(event.currentTarget);
      setEdited(String(fields.get('name') ?? '') !== (current?.name ?? '') || Boolean(fields.get('apiKey')));
    }}>
      <fieldset disabled={disabled}>
        <label>显示名称<input name="name" defaultValue={current?.name} required maxLength={60} placeholder="例如 团队网关" autoFocus /></label>
        <label>接口协议<Select value={protocol} options={[{ value: protocol, label: protocolLabels[protocol] }]} /></label>
        <label>接口地址<input name="address" type="url" required maxLength={1024} value={address}
          placeholder={pi ? 'https://gateway.example.com/v1' : 'https://gateway.example.com'} onChange={event => setAddress(event.target.value)} /></label>
        {http && <p className="pf-settings-muted">HTTP 会以明文传输 API Key 和会话内容。</p>}
        {!pi && <p className="pf-settings-muted">设置写入 <code>settings.json</code>，此网关用于该工作站新启动的 Claude Code 会话。</p>}
        <div className="pf-settings-connection-key">
          <label htmlFor={keyId}>API Key</label>
          <input id={keyId} name="apiKey" type="password" autoComplete="new-password" maxLength={4096}
            placeholder={current?.hasApiKey && !replacingKey ? '已配置' : undefined} required={keyRequired} aria-describedby={keyHint} />
          <small id={keyHint}>{replacingKey ? '更换地址或补齐配置时须输入 API Key。' : current ? '留空保留现有 API Key。' : '仅用于此接口地址。'}</small>
        </div>
      </fieldset>
      {error && <p className="pf-settings-error" role="alert">{error}</p>}
      <div className="pf-settings-connection-form-actions">
        <Button disabled={pending} onClick={onCancel}>取消</Button>
        <Button type="submit" kind="primary" disabled={disabled}>{current ? '保存连接' : '添加连接'}</Button>
      </div>
    </form>
  </section>;
}
