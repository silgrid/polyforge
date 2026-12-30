import type { Unmet } from '@polyforge/workflow/host';

export const ticketOnly = {
  evidence: ['plan-fast', 'plan-light', 'plan-full'],
  refusal(name: string, { tools, branch, verbs, evidence }: Unmet): string {
    const why = [tools.length && `${tools.join('、')} 是票的工具步骤`, branch && `branch（${branch}）是票的代码分支`,
      ...verbs.map(({ step, names }) => `${step} 要改工单（${names.join('、')}）`),
      ...evidence.map(({ step = 'done', names }) => `${step} 欠 ${names.join('、')} 证据`)].filter(Boolean);
    return `${name} 要有票才能跑：${why.join('，')}。请用 pf submit。`;
  },
};
