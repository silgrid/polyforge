import type { ReactNode } from 'react';
import type { SettingsModelConnection } from './settings-types.ts';

export type ConnectionUse = { badge: ReactNode; action: ReactNode; note: ReactNode };

export type ConnectionProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages';
export type ConnectionHarness = 'pi' | 'claude';
export type ConnectionRef = { id: string; version: string };
export type ConnectionModelPick = { id: string; contextTokens?: number; imageInput?: boolean };
export type ConnectionDraft = {
  harness: ConnectionHarness; name: string; protocol: ConnectionProtocol; address: string;
  apiKey?: string; keyRef?: string; models?: readonly ConnectionModelPick[];
};
export type ConnectionEdit = ConnectionRef & { name: string; protocol: ConnectionProtocol; address: string; apiKey?: string };
export type EditableConnection = SettingsModelConnection & ConnectionRef & { protocol: ConnectionProtocol; hasApiKey: boolean };
export type GatewayModel = { id: string; name?: string; contextTokens?: number; imageInput?: boolean };
export type ModelProbe = { protocol: ConnectionProtocol; address: string; apiKey: string }
  | (ConnectionRef & { protocol?: ConnectionProtocol; address?: string });
export type ModelProbeResult = { models: readonly GatewayModel[]; keyRef?: string };
export type SetModelsInput = ConnectionRef & { add?: readonly ConnectionModelPick[]; remove?: readonly string[] };

export const protocols: readonly ConnectionProtocol[] = ['openai-completions', 'openai-responses', 'anthropic-messages'];

export const protocolLabels: Record<ConnectionProtocol, string> = {
  'openai-completions': 'OpenAI 兼容（Chat Completions）',
  'openai-responses': 'OpenAI Responses',
  'anthropic-messages': 'Anthropic Messages',
};

export function isEditableConnection(value: SettingsModelConnection): value is EditableConnection {
  const row = value as Partial<EditableConnection>;
  return row.authentication === 'third-party' && typeof row.version === 'string' && typeof row.hasApiKey === 'boolean' &&
    protocols.includes(row.protocol as ConnectionProtocol) && (row.harness === 'pi' || row.protocol === 'anthropic-messages');
}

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
