import type { RunExitFacts } from './task/dispatch.ts';
const FailExitModel = 'exit_model_class';
const FailRateLimited = 'rate_limited';
const FailUpstreamTransient = 'upstream_transient';
const hostPatterns =
  /(no space left|enospc|disk quota|edquot|permission denied|eacces|read-only file system|erofs|too many open files|emfile|cannot allocate memory|out of memory|enomem|input\/output error|executable file not found|no such file or directory[^\n]*(pi|harness)|权限不够|权限被拒绝|拒绝访问)/iu;

const allowanceText = new RegExp(
  '(\\b401\\b|\\b402\\b|\\b403\\b|payment required|unauthori[sz]ed|authentication|invalid api key|incorrect api key|api key|quota|insufficient|billing|credit|' +
    '余额不足|欠费|(额度|配额)[^，。；,.;\\n]{0,6}(用尽|用完|耗尽|不足|超出|超限)|(超出|超过)了?(额度|配额)|' +
    '账户[^，。；,.;\\n]{0,10}(停用|禁用|冻结)|鉴权失败|认证失败|无效的?(密钥|令牌)|(密钥|令牌)无效|' +
    '(无权限|没有权限|权限不足)[^，。；,.;\\n]{0,6}(模型|接口|API|服务)|(模型|接口|API|服务)[^，。；,.;\\n]{0,6}(无权限|没有权限|权限不足))',
  'iu',
);
const textClasses: readonly { re: RegExp; cause: string; }[] = [
  { re: allowanceText, cause: FailExitModel },
  {
    re: new RegExp(
      '(\\b429\\b|rate[^\\n]?limit|too many requests|overload|' +
        '并发[^，。；,.;\\n]{0,6}(过高|过大|过多|超限|超出|超过)|请求(过于|太)?频繁|请求频率|请求过多|并发超额|限流|速率限制|繁忙|负载过高)',
      'iu',
    ),
    cause: FailRateLimited,
  },
  {
    re: new RegExp(
      '(' +
        'tool\\W{0,3}calls?\\W[^\\n]{0,60}\\b(incomplete|truncated|malformed|unterminated)\\b|' +
        '\\b(incomplete|truncated|malformed|unterminated)\\W{1,3}(json|arguments|tool\\W{0,3}calls?)\\b|' +
        '\\bempty\\W(response|reply|completion)\\b|\\b(0|zero)\\W?(output\\W)?tokens?\\b|' +
        '\\b(upstream|provider|stream|connection)\\W[^\\n]{0,30}\\b(reset|refused|dropped|closed|aborted|ended|interrupted|eof)\\b|' +
        '\\b(upstream|gateway)\\W[^\\n]{0,40}\\btemporarily\\W+unavailable\\b|' +
        '\\bservice\\W+temporarily\\W+unavailable\\b|' +
        '\\bno\\W+available\\W+accounts\\b|' +
        '\\bupstream\\W+model\\W+reported\\W+an\\W+error\\b|' +
        '\\bupstream\\W[^\\n]{0,40}\\bplease\\W+retry\\b)',
      'iu',
    ),
    cause: FailUpstreamTransient,
  },
  {
    re: new RegExp(
      '(model\\W[^\\n]{0,60}(not found|unknown|unresolved|cannot be resolved|could not be resolved|not resolve|invalid\\b|unavailable|not available|unsupported|does not exist)|(unknown|invalid|unparse?able|unresolved|unsupported|no such) model|no models? (found|available|match))',
      'iu',
    ),
    cause: FailExitModel,
  },
];

export function classifyExitFacts(f: Pick<RunExitFacts, 'stderrTail' | 'lastErrors' | 'turnError'>, rules: { transient: readonly RegExp[] | null; model: readonly RegExp[] | null } | null = null) {
  const text = [f.stderrTail.trim().split('\n').at(-1), ...f.lastErrors].filter(Boolean).join(' | ');
  if (hostPatterns.test(text)) return 'exit_host';
  if (allowanceText.test(text)) return FailExitModel;
  if (rules?.transient?.some(re => re.test(text))) return FailUpstreamTransient;
  if (rules?.model?.some(re => re.test(text))) return FailExitModel;
  return textClasses.find(c => c.re.test(text))?.cause ?? (f.turnError ? FailExitModel : 'exit_other');
}
