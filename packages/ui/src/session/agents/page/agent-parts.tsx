import type { AgentText, Workspace } from '@polyforge/contract';
import { projectName } from '../../model/session-groups.ts';
import type { VersionParts } from '../../versions/VersionHistory.tsx';
import { placeOf } from '../ProjectRows.tsx';

const partNames: Record<string, string> = { note: '一句说明', opening: '开场消息', prompt: '提示词' };

export const agentParts = (workspaces: Workspace[]): VersionParts<AgentText> => ({
  list: ({ note, prompt, opening = '', openings }) => Object.entries({ note, opening, ...openings, prompt })
    .map(([part, text]) => ({ part, text })).filter(({ text }) => text),
  title: part => partNames[part] ?? <>{projectName(part)} 的开场消息 <small>{placeOf(workspaces, part)}</small></>,
});
