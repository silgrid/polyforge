import { partyName, type AgentRoundLetter } from './agent-index.ts';

type Given = { hub: string; signal: string; letters: Pick<AgentRoundLetter, 'text' | 'from'>[] };

const place = (hub: string) => hub ? `AIHub ${hub}` : '本机的信';
const marked = (mark: string, text: string) => text.split('\n').map(line => `${mark} ${line}`);
const originals = (letters: Given['letters']) => letters.flatMap(({ from, text }) => [`原文 · ${partyName(from, true)}：`, ...marked('>', text)]);

export const cameId = (hub: string, signal: string) => `came:${hub}:${signal}`;
export const passedId = (hub: string, id: string) => `passed:${hub}:${id}`;
export const learnId = (hub: string, project: string) => `learn:${encodeURIComponent(hub)}__${encodeURIComponent(project)}:`;

export const cameText = ({ hub, signal, letters }: Given, projects: string[], overviews: string[]): string =>
  [`${partyName(letters.at(-1)!.from)} 来信，没有会话在接（信号 ${signal}，${place(hub)}）。`, projects.length ? `共同的项目：${projects.join('、')}` : '没有共同的项目。',
    ...originals(letters), ...(overviews.length ? ['项目概览：', ...overviews] : [])].join('\n');
export const learnText = ({ hub, project, workspace }: { hub: string; project: string; workspace: string }): string =>
  `去了解一下项目 ${project}（AIHub ${hub}），目录 ${workspace}。\n看完后，这一轮的回答只写它的概览，40 行内。主机会存下来，以后来信时给你看。`;
export const passedText = ({ hub, signal, letters }: Given, note = ''): string =>
  [`${partyName(letters.at(-1)!.from)} 的来信（信号 ${signal}，${place(hub)}），由你来回。直接用 \`pf ${hub && `--profile ${hub} `}msg reply ${signal} --text "回信"\` 回对方。`,
    ...(note && ['附言：', ...marked('|', note)]), ...originals(letters)].join('\n');

export function learnedProject(id: string): string | undefined {
  const project = /^learn:[^:]*?__([^:]+):/.exec(id)?.[1];
  return project && decodeURIComponent(project);
}

export function writtenWords({ id, text }: { id: string; text: string }): string {
  const project = learnedProject(id);
  if (project) return `绑定了项目「${project}」`;
  if (!/^(?:came|passed):/.test(id)) return text;
  const rows = text.split('\n').slice(1), under = (mark: string, from: number) => {
    const end = rows.findIndex((row, at) => at > from && !row.startsWith(`${mark} `));
    return rows.slice(from + 1, end < 0 ? undefined : end).map(row => row.slice(2)).join('\n');
  };
  const letters = rows.flatMap((row, at) => row.startsWith('原文 · ') ? [under('>', at)] : []), note = rows.indexOf('附言：');
  return [...letters, ...(note < 0 ? [] : [`附言：${under('|', note)}`])].join('\n\n');
}

export const passedLine = (id: string, to: string) => `passed ${id} to ${to}\n`;
export const passedTo = (output: string): string[] => [...output.matchAll(/^passed \S+ to agent:([\w-]+)@localhost$/gm)].map(([, id]) => id!);
