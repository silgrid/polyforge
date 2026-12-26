import type { ReactNode } from 'react';
import type { SettingsModelConnection } from './types.ts';

/** How a harness's gateway stands among its accounts, on its card: whether it is in use, what takes it into use, a word under it. */
export type ConnectionUse = { badge: ReactNode; action: ReactNode; note: ReactNode };

/** Pi models.json `api` values a third-party connection may use; Claude Code's gateway is always anthropic-messages. */
export type ConnectionProtocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages';
export type ConnectionHarness = 'pi' | 'claude';
export type ConnectionRef = { id: string; version: string };
/** A model picked from a gateway's list, with the metadata the list reported; absent fields keep Pi's default. */
export type ConnectionModelPick = { id: string; contextTokens?: number; imageInput?: boolean };
/**
 * A new third-party connection. The key travels once: either `apiKey`, or `keyRef`, the host's handle for the key a
 * model-list probe of the same address already sent. `models`: Pi only.
 */
export type ConnectionDraft = {
  harness: ConnectionHarness; name: string; protocol: ConnectionProtocol; address: string;
  apiKey?: string; keyRef?: string; models?: readonly ConnectionModelPick[];
};
/** A saved connection's name, protocol (Pi only may change it), address and, optionally, a new key. */
export type ConnectionEdit = ConnectionRef & { name: string; protocol: ConnectionProtocol; address: string; apiKey?: string };
export type EditableConnection = SettingsModelConnection & ConnectionRef & { protocol: ConnectionProtocol; hasApiKey: boolean };
/** One entry of a gateway's model list as the host read it. */
export type GatewayModel = { id: string; name?: string; contextTokens?: number; imageInput?: boolean };
/**
 * The host reads a gateway's model list (Pi only): a new connection sends its address, protocol and key once; a saved
 * one names itself and the host uses its saved key (a changed address needs a new key).
 */
export type ModelProbe = { protocol: ConnectionProtocol; address: string; apiKey: string }
  | (ConnectionRef & { protocol?: ConnectionProtocol; address?: string });
/** `keyRef`: for a new connection, the handle its add sends instead of the key again (kept in the host's memory). */
export type ModelProbeResult = { models: readonly GatewayModel[]; keyRef?: string };
/** Adds and removes a saved Pi connection's models in one write; a removed model in use is refused with the reason. */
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
