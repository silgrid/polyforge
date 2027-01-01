import { RunsScope, isRunID, object as record, validWorkItem, workflowIdPattern, type WorkflowSessionKey } from '@polyforge/contract';
import { isProfile, isProject } from '@polyforge/workspace';

export type ButlerSessionKey = { cell: string; project: string; generation: number; wi: string; book?: string };
export type { WorkflowSessionKey };
export type SessionKind =
  | { kind: 'butler'; butler: ButlerSessionKey }
  | { kind: 'workflow'; workflow: WorkflowSessionKey };

const handbookHash = /^[0-9a-f]{64}$/;

export const validButlerKey = (value: unknown): value is ButlerSessionKey => {
  const key = record(value);
  if (key === undefined) return false;
  const keys = Object.keys(key);
  if (keys.some(name => !['cell', 'project', 'generation', 'wi', 'book'].includes(name))) return false;
  if (keys.length !== 4 + (key.book !== undefined ? 1 : 0)) return false;
  const ticket = isProfile(key.cell) && isProject(key.project) && validWorkItem(key.wi);
  const run = key.cell === RunsScope.hub && key.project === RunsScope.project && isRunID(key.wi);
  const validGen = Number.isSafeInteger(key.generation) && (key.generation as number) >= 1;
  const validBook = key.book === undefined || (typeof key.book === 'string' && handbookHash.test(key.book));
  return (ticket || run) && validGen && validBook;
};

export const validWorkflowKey = (value: unknown): value is WorkflowSessionKey => {
  const key = record(value);
  return key !== undefined && Object.keys(key).length === 1 && typeof key.id === 'string' && workflowIdPattern.test(key.id);
};

export const maxSessionTitle = 200;

export const validTitle = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() && Array.from(value).length <= maxSessionTitle
  && !/[\u0000-\u001f\u007f]/.test(value);
