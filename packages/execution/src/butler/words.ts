import { ownerPausedWhy } from '@polyforge/contract';
import type { Words } from '@polyforge/workflow/host';

export const ticketWords: Words = {
  idle: '你这一轮已经结束，工单没有新进展',
  stuck: '叫醒过一次，仍没有进展，已停下等你答复。告诉启动智能体怎么做，它就接着跑。',
  noModel: '启动智能体的模型链里没有本机可用的模型',
  removed: '工单行已撤下',
  question: '停下要带上问题（question）：写明要用户答什么',
  note: '启动智能体附言',
  paused: ownerPausedWhy,
  beforeTurn: '还没轮到你时：可以读、跑检查、回信、建自己的检出目录、写自己的 `artifacts/` 记录；不改被审的代码，不提交。',
  stale: '这是旧版本的结果',
  waitBusy: '还在等运行中的测试收尾',
  waitExclusive: '还在等独占检查结束',
  notReply: id => `不能放行：${id} 不是用户对这张工单的正式答复`,
};
