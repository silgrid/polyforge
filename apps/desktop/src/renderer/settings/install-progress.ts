// The native host install's stage and step-list rows: pure functions, so the settings' unit tests drive them.
/** install/upgrade/rollback 的当前阶段：0 连接 1 预检 2 安装 3 完成。 */
export function installStageOf(input: {
  connected: boolean;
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

/** The step list's rows: each step once in the order it first appeared — the ones before the last are done, the last
 * one runs unless it failed, a failed one keeps its code for the reason line. */
export function installStepRows(events: readonly { step: string; ev: string; code?: string; t?: string }[],
  done?: 'committed' | 'rolled-back' | 'failed'): InstallStepRow[] {
  const rows = new Map<string, InstallStepRow>();
  for (const event of events) {
    if (event.ev === 'committed' || event.ev === 'rolled-back') continue;
    const row = rows.get(event.step) ?? { step: event.step, state: 'current' as const, ...(event.t !== undefined && { at: event.t }) };
    if (event.ev === 'fail') { row.state = 'fail'; row.code = event.code; }
    else if (row.state !== 'fail' && event.ev === 'skip') row.state = 'done';
    rows.set(event.step, row);
  }
  const list = [...rows.values()];
  if (done === 'committed') {
    for (const row of list) if (row.state !== 'fail') row.state = 'done';
  } else {
    for (const [index, row] of list.entries()) if (index < list.length - 1 && row.state !== 'fail') row.state = 'done';
  }
  return list;
}
