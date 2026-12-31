import { configCandidateList, configFields, configRequireValue, laneAgentAccess, type LaneAgent } from '@polyforge/contract';
import { parse, stringify } from 'yaml';
import { splitHead } from './header.ts';

const reason = 'AGENT.md 格式错误';
const checkHead = configFields<Omit<LaneAgent, 'prompt'>>({
  models: configCandidateList(reason),
  access: (value, key) => configRequireValue(laneAgentAccess.some(name => name === value), key, `${reason}（可用：${laneAgentAccess.join('、')}）`),
}, [], reason);

const opensHead = /^---\r?(\n|$)/;

export function parseAgent(md = ''): LaneAgent {
  const split = splitHead(md);
  if (!split && opensHead.test(md)) throw new Error(`${reason}：开头的 --- 没有结束的 ---`);
  const { yaml, body } = split ?? { yaml: '', body: md };
  const head: Omit<LaneAgent, 'prompt'> = parse(yaml) ?? {};
  checkHead(head, 'AGENT.md');
  return { ...head, prompt: body.trim() };
}

export function formatAgent({ models, access, prompt }: LaneAgent): string {
  const head = { ...(models && { models }), ...(access && { access }) };
  if (Object.keys(head).length) return `---\n${stringify(head)}---\n${prompt}`;
  return opensHead.test(prompt) ? `---\n---\n${prompt}` : prompt;
}
