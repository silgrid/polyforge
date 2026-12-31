import type { Words } from '@polyforge/workflow/host';

export const ticketWords: Words = {
  idle: '你这一轮已经结束，工单没有新进展',
  stuck: '叫醒过一次，仍没有进展，已停下等你答复。告诉启动智能体怎么做，它就接着跑。',
  noModel: '启动智能体的模型链里没有本机可用的模型',
  removed: '工单行已撤下',
  question: '停下要带上问题（question）：写明要用户答什么',
  note: '启动智能体附言',
  notReply: id => `不能放行：${id} 不是用户对这张工单的正式答复`,
};
