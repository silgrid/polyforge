export const engineRetryFirstMs = 30_000;
export const engineRetryCapMs = 300_000;
export const engineRetrySoonMs = 1000;

export function engineRetryMs(failures: number): number {
  return Math.min(engineRetryFirstMs * 2 ** Math.max(0, failures - 1), engineRetryCapMs);
}

export const engineTextPrefix = '执行引擎';

export function engineDownText(reason: string | undefined): string {
  if (reason === undefined || reason === 'starting') return `${engineTextPrefix}正在启动，请稍后再试。`;
  const why = reason.replace(/\bCells?\b/g, 'AIHub').replace(/\s+/g, ' ').trim().replace(/[。.]$/, '');
  return `${engineTextPrefix}未运行：${why}。修正配置后会自动恢复。`;
}
