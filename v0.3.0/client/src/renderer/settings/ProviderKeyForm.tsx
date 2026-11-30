import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { useSettingsDraft } from './feedback.tsx';
import type { SettingsPiAuthorization } from './types.ts';
import { Button, PageHead, Select } from './ui.tsx';

// Pi 1.4 built-in providers that take one stored API key (provider IDs from pi-ai's env-api-keys).
// Pi presets their address and protocol; only the key is written to auth.json.
export const piKeyProviders: readonly { value: string; label: string }[] = [
  ['anthropic', 'Anthropic'], ['openai', 'OpenAI'], ['google', 'Google Gemini'], ['deepseek', 'DeepSeek'],
  ['openrouter', 'OpenRouter'], ['mistral', 'Mistral'], ['groq', 'Groq'], ['xai', 'xAI'], ['cerebras', 'Cerebras'],
  ['zai', 'ZAI Coding Plan'], ['moonshotai', 'Moonshot AI'], ['minimax', 'MiniMax'], ['kimi-coding', 'Kimi For Coding'],
  ['fireworks', 'Fireworks'], ['together', 'Together AI'], ['huggingface', 'Hugging Face'],
  ['vercel-ai-gateway', 'Vercel AI Gateway'], ['nvidia', 'NVIDIA NIM'], ['ant-ling', 'Ant Ling'],
].map(([value, label]) => ({ value, label }));

export function providerLabel(provider: string) {
  return piKeyProviders.find(option => option.value === provider)?.label ?? provider;
}

export function ProviderKeyForm({ provider: fixed, authorizations, disabled, pending, error, onSave, onCancel }: {
  provider?: string;
  authorizations?: readonly SettingsPiAuthorization[];
  disabled: boolean;
  pending: boolean;
  error: string;
  onSave: (input: { provider: string; apiKey: string }) => void;
  onCancel: () => void;
}) {
  const [provider, setProvider] = useState(fixed ?? '');
  const [typed, setTyped] = useState(false);
  const keyId = useId();
  const existing = authorizations?.find(row => row.provider === provider);
  const options = piKeyProviders.map(option => {
    const method = authorizations?.find(row => row.provider === option.value)?.method;
    return method && method !== 'api-key' ? { ...option, label: `${option.label}（已用其他方式授权）` } : option;
  });
  const blocked = Boolean(existing && existing.method !== 'api-key');
  useSettingsDraft(typed || (!fixed && provider) ? (fixed ? 'API Key 尚未保存' : '新连接尚未添加') : undefined, onCancel);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || blocked || !provider) return;
    const input = event.currentTarget.elements.namedItem('apiKey') as HTMLInputElement;
    const apiKey = input.value.trim();
    input.value = '';
    setTyped(false);
    onSave({ provider, apiKey });
  }

  const title = fixed ? `更新 ${providerLabel(fixed)} API Key` : '添加预设服务商 API Key';
  return <section className="pf-settings-connection-editor" aria-label={title}>
    <PageHead title={title} description="地址和协议由 Pi 预设，只需填写 API Key。" />
    <form onSubmit={submit} autoComplete="off">
      <fieldset disabled={disabled}>
        <label>预设服务商<Select label="预设服务商" value={provider} options={fixed ? [{ value: fixed, label: providerLabel(fixed) }] : options}
          placeholder="选择服务商" onChange={fixed ? undefined : setProvider} /></label>
        <div className="pf-settings-connection-key">
          <label htmlFor={keyId}>API Key</label>
          <input id={keyId} name="apiKey" type="password" autoComplete="new-password" maxLength={4096} required
            autoFocus={Boolean(fixed)} onInput={event => setTyped(Boolean(event.currentTarget.value))} aria-describedby={`${keyId}-hint`} />
          <small id={`${keyId}-hint`}>{blocked ? '此服务商已使用 OAuth 等其他方式授权，请在 Pi 中管理。' :
            existing ? '保存后替换 Pi 已记录的 API Key。' : '写入 Pi 原生 auth.json，保存后不再显示。'}</small>
        </div>
      </fieldset>
      {error && <p className="pf-settings-error" role="alert">{error}</p>}
      <div className="pf-settings-connection-form-actions">
        <Button disabled={pending} onClick={onCancel}>取消</Button>
        <Button type="submit" kind="primary" disabled={disabled || blocked || !provider}>{fixed ? '保存 API Key' : '添加连接'}</Button>
      </div>
    </form>
  </section>;
}
