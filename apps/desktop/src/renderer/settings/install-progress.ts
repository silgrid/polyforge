// The native host install's stage and step-list rows: pure functions, so the settings' unit tests drive them.
/** install/upgrade/rollback 的当前阶段：0 连接 1 检查 2 安装 3 完成。 */
export function installStageOf(input: {
  connected: boolean;
  /** 预检列表已得：接口定稿的参数；归段规则本身不按它分支（已登录未开始即停在 ②）。 */
  checked?: boolean;
  events: readonly { step: string; ev: string }[];
  done?: 'committed' | 'rolled-back' | 'failed';
}): 0 | 1 | 2 | 3 {
  if (!input.connected) return 0;
  if (input.done === 'committed') return 3;
  const last = input.events.at(-1);
  // 已登录且操作未开始（或仍在 preflight 步）停在 ②；claim 及之后（含 undo-*/cancel）进入 ③。
  return !last || last.step === 'preflight' ? 1 : 2;
}

export type InstallStepRow = { step: string; state: 'done' | 'current' | 'fail'; code?: string; at?: string };

/** The step list's rows, finalized by the last attempt only: an earlier attempt's failure must not outlive a resume.
 * Each step appears once in the order it first reached; the last event's step is the running one unless it already
 * failed, a failed one keeps its code for the reason line, and a terminal outcome leaves no row running. */
export function installStepRows(events: readonly { step: string; ev: string; code?: string; t?: string; attempt?: number }[],
  done?: 'committed' | 'rolled-back' | 'failed'): InstallStepRow[] {
  const attempt = events.at(-1)?.attempt;
  const latest = attempt === undefined ? events : events.filter(event => event.attempt === attempt);
  const rows = new Map<string, InstallStepRow>();
  for (const event of latest) {
    if (event.ev === 'committed' || event.ev === 'rolled-back') continue;
    const row = rows.get(event.step) ?? { step: event.step, state: 'current' as const, ...(event.t !== undefined && { at: event.t }) };
    // A terminal 'failed' ends without a 'fail' line before it (an uninstall's finish does); it marks its own row.
    if (event.ev === 'fail' || event.ev === 'failed') { row.state = 'fail'; row.code = event.code; }
    else if (row.state !== 'fail' && event.ev === 'skip') row.state = 'done';
    rows.set(event.step, row);
  }
  const list = [...rows.values()];
  const last = latest.filter(event => event.ev !== 'committed' && event.ev !== 'rolled-back').at(-1);
  for (const row of list) {
    if (row.state === 'fail') continue;
    if (done && done !== 'failed' || row.step !== last?.step) row.state = 'done';
    else if (done === 'failed') row.state = 'fail';
  }
  return list;
}

/** The install screen's bar: the share of the steps that have appeared and already finished; a committed
 * operation fills it whatever rows remain. */
export function installBarOf(rows: readonly InstallStepRow[], done?: 'committed' | 'rolled-back' | 'failed'): number {
  if (!rows.length) return 0;
  if (done === 'committed') return 1;
  return Math.max(0, Math.min(1, rows.filter(row => row.state === 'done').length / rows.length));
}

/** The install failure card's engine line: the host log's last `pf daemon:` line — the engine's own refusal to
 * start, quoted above the log tail it came from. journalctl prefixes its lines with a time and host, so the quote
 * starts at the verdict itself, not at the timestamp in front of it. */
export function engineRefusalLine(log: string | undefined): string | undefined {
  if (!log) return undefined;
  for (const line of log.split('\n').reverse()) {
    const at = line.indexOf('pf daemon:');
    if (at >= 0) return line.slice(at).trim();
  }
  return undefined;
}
