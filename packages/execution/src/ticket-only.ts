import type { LaneHeader } from '@polyforge/contract';
import { unmet, type Unmet } from '@polyforge/workflow/host';

const evidence = ['plan-fast', 'plan-light', 'plan-full'];

export const ticketOnly = {
  evidence, needs: (header: LaneHeader) => unmet(header, evidence) !== undefined,
  place(_run: unknown, { repo }: { repo?: string }): string | undefined {
    if (repo) throw new Error(`Unknown repository: ${repo}`);
    return undefined;
  },
  refusal(name: string, { tools, branch, verbs, evidence }: Unmet): string {
    const why = [tools.length && `${tools.join('、')} 是工单的工具步骤`, branch && `branch（${branch}）是工单的代码分支`,
      ...verbs.map(({ step, names }) => `${step} 要改工单（${names.join('、')}）`),
      ...evidence.map(({ step = 'done', names }) => `${step} 欠 ${names.join('、')} 证据`)].filter(Boolean);
    return `${name} 要有工单才能跑：${why.join('，')}。请用 pf submit。`;
  },
};
