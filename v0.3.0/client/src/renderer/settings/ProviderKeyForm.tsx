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
