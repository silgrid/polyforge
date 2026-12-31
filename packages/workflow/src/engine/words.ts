export type Words = {
  idle: string; stuck: string; noModel: string; removed: string; question: string; note: string;
  notReply(id: string): string;
};

export const runWords: Words = {
  idle: '你这一轮已经结束，运行没有新进展',
  stuck: '叫醒过一次，仍没有进展，已停下等答复。说一声怎么做，它就接着跑。',
  noModel: '本机没有可用的模型',
  removed: '这次运行已经结束',
  question: '停下来要带上问题（question）：写明要答什么',
  note: '启动智能体附言',
  notReply: id => `不能放行：${id} 不是用户对这次运行的正式答复`,
};
