export const mentionMark = '［要联系的会话］';
export const agentsMark = '［提到的智能体］';
export const referenceMark = '［引用记忆］';

export const markWords = (mark: string) => mark.slice(1, -1);

export const turnTextLimit = 800;

const sessionRow = '- .+（.+），地址 (?<address>\\S+?)：用 `pf (?:--profile \\S+ )?msg send --to \\k<address> --text "要说的话"` 联系，回信会送到本会话。';
const agentRow = '- .+，智能体编号 (?<agent>\\S+?)：派它用 `pf agent start --agent \\k<agent> --text "任务"`；写进提示词或工作流时也写这个编号。';

const listAtEnd = (mark: string, row: string) => new RegExp(`(?:^|\\n\\n)${mark}(?<rows>(?:\\n${row})+)$`, 'u');
const sessionsAtEnd = listAtEnd(mentionMark, sessionRow);
const agentsAtEnd = listAtEnd(agentsMark, agentRow);

export type MarkedList = { mark: string; rows: string };

export function splitLists(text: string): { own: string; lists: MarkedList[] } {
  const agents = agentsAtEnd.exec(text);
  const before = agents ? text.slice(0, agents.index) : text;
  const sessions = sessionsAtEnd.exec(before);
  return {
    own: sessions ? before.slice(0, sessions.index) : before,
    lists: [
      ...sessions ? [{ mark: mentionMark, rows: sessions.groups!.rows!.slice(1) }] : [],
      ...agents ? [{ mark: agentsMark, rows: agents.groups!.rows!.slice(1) }] : [],
    ],
  };
}

const cutInside = (mark: string, row: string) => `${mark}(?:\\n(?:${row}\\n[^]*|.*))?`;
const listCut = new RegExp(`(?:^|\\n\\n)(?:${cutInside(mentionMark, sessionRow)}|${cutInside(agentsMark, agentRow)})$`, 'u');

export function beforeCutList(text: string): { own: string; mark: string } | undefined {
  const cut = listCut.exec(text);
  if (!cut) return;
  return { own: text.slice(0, cut.index), mark: cut[0].includes(mentionMark) ? mentionMark : agentsMark };
}
