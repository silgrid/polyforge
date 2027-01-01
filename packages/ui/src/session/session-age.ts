import type { SessionAge } from '@polyforge/contract';
import { formatBytes, formatDuration } from '../kit/format.ts';

export function ageFacts({ worked, rounds, bytes }: SessionAge = {}): { name: string; value: string; text: string }[] {
  const fact = (name: string, value: string, text = value) => ({ name, value, text });
  const time = worked === undefined ? undefined : formatDuration(worked, true);
  return [...(time === undefined ? [] : [fact('运行', time, `运行 ${time}`)]), ...(rounds === undefined ? [] : [fact('对话', `${rounds} 轮`)]),
    ...(bytes === undefined ? [] : [fact('记录', formatBytes(bytes))])];
}
