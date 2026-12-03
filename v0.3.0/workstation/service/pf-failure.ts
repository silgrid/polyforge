import { homedir } from 'node:os';
import { redactedTail } from './harnesses.ts';
import { record } from './http.ts';
import { pfMissing } from './pf-run.ts';
import type { PfResult } from './pf-run.ts';

// Why a pf read did not answer usably, as a page shows it under its own sentence: `reason`, one line naming whose read
// it was and pf's cause, and `detail`, what 「复制详情」 copies (each failed call, its exit and the end of its output,
// credentials masked). The work-item lists and the settings read report their failures this way.

/**
 * A read pf did not answer usably: whose it was (an AIHub·项目 for a queue, an AIHub for its tasks or jobs, a part of
 * the settings), the step and pf call (`target.profile` when it names a Cell), and what came back. `shape` names what a
 * JSON answer lacked.
 */
export type ReadFailure = Readonly<{ where: string; step: string; target: Readonly<{ profile?: string; cwd: string }>;
  args: readonly string[]; result: PfResult; timeout: number; shape: string }>;

export function readFailure(where: string, step: string, target: Readonly<{ profile?: string; cwd: string }>, args: readonly string[],
  result: PfResult, timeout: number, shape: string): ReadFailure {
  return { where, step, target: { ...(target.profile ? { profile: target.profile } : {}), cwd: target.cwd }, args, result, timeout, shape };
}

/** pf's words on one capped line, HOME shortened and anything credential-like masked. */
function oneLine(text: string, max = 300): string {
  const flat = redactedTail(text.replace(/\s+/g, ' ').trim(), [[homedir(), '~']]);
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** The cause in a few words: pf's code and message, its time limit, its exit status, unreadable output, a missing pf. */
function failureCause({ result, timeout, shape, args }: ReadFailure): string {
  if (result.kind === 'missing') return pfMissing.replace(/。$/, '');
  if (result.kind === 'json') return `pf 的输出缺少${shape}`;
  if (result.timedOut) return `pf 未在 ${timeout / 1000} 秒内返回`;
  const said = oneLine(result.detail).replace(/。$/, '');
  // The paged summary list (polyforge#286) needs a pf and an AIHub that know it; neither falls back to the whole list.
  if (args[0] === 'queue' && args.includes('--summary')) {
    // pf's flag parser rejects an unknown flag with exit 2 and no code; with --json every server error carries one.
    if (result.exit === 2 && !result.code) return '本机 pf 版本过旧，不支持工单摘要分页（--summary / --after），请升级 pf';
    if (result.code === 'CORE-404' && result.detail.startsWith('queue --summary:')) {
      return `AIHub 版本过旧，不支持工单摘要列表，请升级 AIHub（pf 返回 ${result.code}：${said}）`;
    }
    if (!result.code && result.detail.startsWith('queue --after:')) return `AIHub 版本过旧，不支持工单列表分页，请升级 AIHub（pf：${said}）`;
  }
  if (result.code) return `pf 返回 ${result.code}：${said}`;
  const exited = `pf 以状态 ${result.exit} 退出`;
  return result.exit && said !== exited ? `${exited}：${said}` : said;
}

/** One failure for 「复制详情」: the step, the pf call (argv carries no secret), pf's code, message, exit and stderr tail. */
function failureDetail(failure: ReadFailure): string {
  const { where, step, target, args, result, timeout } = failure;
  const home: [string, string][] = [[homedir(), '~']];
  const argv = [...(target.profile ? ['--profile', target.profile] : []), '--json', ...args];
  const lines = [where, `步骤：${step}`, `命令：pf ${argv.join(' ')}`,
    `目录：${redactedTail(target.cwd, home)}`, `时限：${timeout / 1000} 秒`, `原因：${failureCause(failure)}`];
  if (result.kind === 'refused') {
    if (result.code) lines.push(`错误码：${result.code}`);
    lines.push(`信息：${oneLine(result.detail, 2000)}`, `退出码：${result.exit ?? '无'}`);
    const context = result.context && redactedTail(result.context, home);
    if (context) lines.push('--- pf 输出末尾 ---', context);
  } else if (result.kind === 'json') {
    const value = record(result.value);
    lines.push(`内容：${value ? `顶层字段 ${oneLine(Object.keys(value).slice(0, 20).join(', ')) || '（无）'}` : '不是 JSON 对象'}`);
  }
  return lines.join('\n');
}

/**
 * Failures as `reason` (one line: whose read and why) and `detail` (what 「复制详情」 copies), also written to the host
 * log under `[<log>]`. Without a failure: no fields.
 */
export function failureReport(failures: readonly ReadFailure[], what: string, log = 'work-items'): { reason?: string; detail?: string } {
  if (!failures.length) return {};
  // The reads of one pair (one per status) often fail alike: each different cause once.
  const causes = [...new Set(failures.map(failure => `${failure.where}：${failureCause(failure)}`))];
  const shown = causes.slice(0, 3);
  const more = causes.length - shown.length;
  const reason = `${shown.join('；')}${more ? `；另有 ${more} 处` : ''}。`;
  const detail = failures.map(failureDetail).join('\n\n');
  console.error(`[${log}] ${what}${reason}\n${detail}`);
  return { reason, detail };
}
