import { useRef, useState } from 'react';
import { Dialog, Field } from '../ui/index.ts';
import type { SettingsPiAuthorization } from './types.ts';
import { Button, Select } from './ui.tsx';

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

/** Adds or replaces a preset provider's API key in a dialog; the key field clears on submit, and closing drops the input. */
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
  const key = useRef<HTMLInputElement>(null);
  const existing = authorizations?.find(row => row.provider === provider);
  const options = piKeyProviders.map(option => {
    const method = authorizations?.find(row => row.provider === option.value)?.method;
    return method && method !== 'api-key' ? { ...option, label: `${option.label}（已用其他方式授权）` } : option;
  });
  const blocked = Boolean(existing && existing.method !== 'api-key');

  function submit() {
    const input = key.current;
    if (disabled || blocked || !provider || !input) return;
    const apiKey = input.value.trim();
    input.value = '';
    onSave({ provider, apiKey });
  }

  return <Dialog title={fixed ? `更新 ${providerLabel(fixed)} API Key` : '添加预设服务商 API Key'} onClose={() => { if (!pending) onCancel(); }}
    onSubmit={submit} footer={<>
      <Button disabled={pending} onClick={onCancel}>取消</Button>
      <Button type="submit" kind="primary" disabled={disabled || blocked || !provider}>{fixed ? '保存 API Key' : '添加连接'}</Button>
    </>}>
    <p className="pf-settings-muted">地址和协议由 Pi 预设，只需填写 API Key。</p>
    <Field label="预设服务商"><Select label="预设服务商" value={provider} options={fixed ? [{ value: fixed, label: providerLabel(fixed) }] : options}
      placeholder="选择服务商" disabled={disabled} onChange={fixed ? undefined : setProvider} /></Field>
    <Field label="API Key" hint={blocked ? '此服务商已使用 OAuth 等其他方式授权，请在 Pi 中管理。' :
      existing ? '保存后替换 Pi 已记录的 API Key。' : '写入 Pi 原生 auth.json，保存后不再显示。'}>
      <input ref={key} name="apiKey" type="password" autoComplete="new-password" maxLength={4096} required disabled={disabled} /></Field>
    {error && <p className="desktop-form-error" role="alert">{error}</p>}
  </Dialog>;
}
