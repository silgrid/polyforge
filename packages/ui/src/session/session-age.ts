import type { SessionAge } from '@polyforge/contract';
import { formatBytes, formatDuration } from '../kit/format.ts';

export const ageFacts = ({ worked, rounds, bytes }: SessionAge = {}): { name: string; value: string; named?: true }[] => [
  ...(worked === undefined ? [] : [{ name: '跑了', value: formatDuration(worked, true), named: true as const }]),
  ...(rounds === undefined ? [] : [{ name: '对话', value: `${rounds} 轮` }]),
  ...(bytes === undefined ? [] : [{ name: '记录', value: formatBytes(bytes) }]),
];
