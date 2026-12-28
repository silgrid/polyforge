// `usage_report` is documented as experimental: https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { object } from '@polyforge/contract';
import type { QuotaMeter } from '@polyforge/contract';
import { withClaudeSettings } from '../../claude-account.ts';
import { quotaAnswer, windowReading } from './command.ts';
import type { QuotaSource } from './index.ts';

const args = ['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--safe-mode',
  '--strict-mcp-config', '--tools', ''];
// With it on, Claude Code does not ask for the limits and reports none.
const asked = { env: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '' } };
const labels: Readonly<Record<string, string>> = { session: '5 小时', weekly_all: '每周', weekly_scoped: '每周' };

function usageReport(stdout: string): Record<string, unknown> | undefined {
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    const message = object(JSON.parse(line));
    const report = message?.type === 'assistant' && object(message.usage_report);
    if (report) return report;
  }
}

export function claudeMeters(stdout: string, known: boolean): QuotaMeter[] | undefined {
  const report = usageReport(stdout);
  if (!report || report.rate_limits === null && !known) return undefined;
  const limits = object(report.rate_limits)?.limits;
  if (!Array.isArray(limits)) throw new Error('The usage report has no limits.');
  return limits.map(value => {
    const limit = object(value);
    if (typeof limit?.kind !== 'string') throw new Error('A usage limit has no kind.');
    const { kind, percent, resets_at: resetsAt } = limit;
    const scope = object(limit.scope);
    const name = object(scope?.model)?.display_name ?? object(scope?.surface)?.display_name;
    const label = Object.hasOwn(labels, kind) ? labels[kind]! : kind;
    return { type: 'limit', id: name ? `${kind}:${name}` : kind, label: name ? `${label} ${name}` : label, ...windowReading(percent, resetsAt) };
  });
}

export const claudeQuota = (select: () => string | undefined, of: (account: string) => { env: NodeJS.ProcessEnv; args: string[] }): QuotaSource => ({
  interval: 0,
  note: '官方没有说明能不能定时查，默认关闭',
  async read({ id, credential }, { signal, known }) {
    if (credential === 'api-key' || credential === 'other') return undefined;
    const cwd = await mkdtemp(join(tmpdir(), 'pf-usage-'));
    const { env, args: login } = of(id);
    try { return claudeMeters(await quotaAnswer(select(), withClaudeSettings([...login, ...args], asked), { env, cwd, signal }), known); }
    finally { await rm(cwd, { recursive: true, force: true }); }
  },
});
