export type TaskOutcome = 'completed' | 'failed' | 'stopped';

export const taskStopped = '被停止了，没做完。';
export const taskArchived = '会话已归档，没做完。';
export const taskDeleted = '会话已删除，没做完。';
export const taskHostExited = '主机中途退出，没做完。';
export const taskTruncated = '没做完：输出到上限被截断，可以回信让它接着做。';

const failedPrefix = '出错停下了：';
const undeliveredPrefix = '任务没送进去：';
const noModelLeftPrefix = '几个模型都用不了：';
const modelNotSwitchedPrefix = '没有换模型：';

export const taskFailed = (why: string) => `${failedPrefix}${why}`;
export const taskUndelivered = (why: string) => `${undeliveredPrefix}${why}`;
export const taskOpenedUndelivered = (why: string) => `会话开了，${taskUndelivered(why)}`;
export const taskNoModelLeft = (tried: string) => `${noModelLeftPrefix}\n${tried}`;
export const taskModelNotSwitched = (tried: string, why: string) => `${tried}\n${modelNotSwitchedPrefix}${why}`;
export const taskResultItem = (index: number, text: string) => `第 ${index} 件：${text}`;

const cutShort = new RegExp(`^(?:${[
  `(${taskStopped})`,
  failedPrefix,
  taskHostExited,
  taskTruncated,
  taskArchived,
  taskDeleted,
  undeliveredPrefix,
  noModelLeftPrefix,
  `[^\\n：]+：[^]*\\n${modelNotSwitchedPrefix}`,
].join('|')})`);

export function taskOutcome(text: string): TaskOutcome {
  const cuts = text.split(/^第 \d+ 件：/mu).flatMap(part => {
    const cut = cutShort.exec(part);
    return cut ? [cut] : [];
  });
  if (!cuts.length) return 'completed';
  return cuts.some(cut => !cut[1]) ? 'failed' : 'stopped';
}
