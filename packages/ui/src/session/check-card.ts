/** One line of a completion check: `key` as the lane names it, `label` as the page does, `text` why it is missing or a note. */
export type CheckItem = { key: string; label: string; text?: string };
/** `other`: the output holds more than the check, so the command keeps its own card too. */
export type CheckResult = { missing: CheckItem[]; present: CheckItem[]; other: boolean };

// `pf` puts its error code before the first line; the harness adds a line of its own about the exit code.
const head = /^(?:pf: DAEMON-409: )?完成检查没过，缺 (\d+) 项$/;
const line = /^- (缺|有) ([^：]+)(?:：(.+))?$/;
const exitLine = /^(?:Exit code \d+|Command exited with code \d+)?$/;

const labels: Record<string, (name: string) => string> = {
  evidence: name => `${name} 的证据`, file: name => `文件 ${name}`, handoff: name => `交接里的 ${name}`, merge: name => `${name} 合入的提交`,
};
function label(key: string, missing: boolean): string {
  if (key === 'idle') return '还有步骤或工具在跑';
  if (key === 'wrap_report') return missing ? '收尾报告' : '收尾报告已登记';
  const at = key.indexOf(':');
  return labels[key.slice(0, at)]?.(key.slice(at + 1)) ?? key;
}

/**
 * The refused completion in a command's output (`pf run decide --done`, checkDone in packages/execution): its fixed
 * lines, missing items first. Undefined for anything else, a list cut short included: that stays plain output.
 */
export function parseCheck(output: string | undefined): CheckResult | undefined {
  if (!output?.includes('完成检查没过')) return;
  const lines = output.split('\n');
  const start = lines.findIndex(text => head.test(text));
  if (start < 0) return;
  const missing: CheckItem[] = [], present: CheckItem[] = [];
  let end = start + 1;
  for (let match; (match = line.exec(lines[end] ?? '')); end++) {
    const [, state, key, text] = match;
    if (state === '缺' && (!text || present.length)) return;
    (state === '缺' ? missing : present).push({ key: key!, label: label(key!, state === '缺'), ...(text ? { text } : {}) });
  }
  if (!missing.length || missing.length !== Number(head.exec(lines[start]!)![1])) return;
  return { missing, present, other: [...lines.slice(0, start), ...lines.slice(end)].some(text => !exitLine.test(text)) };
}
