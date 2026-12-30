import type { Words } from '@polyforge/workflow/host';

export const ticketWords: Words = {
  idle: '你这一轮已经结束，票没有新进展',
  stuck: '叫醒过一次，仍没有进展，已停票等你。告诉票管家怎么做，它就接着跑。',
  noModel: '票管家的模型链里没有本机可用的模型',
  removed: '票行已撤下',
  question: '停票要带上问题（question）：写明要所有者答什么',
  note: '管家附言',
  notReply: id => `不能放行：${id} 不是所有者对这张票的正式答复`,
};
