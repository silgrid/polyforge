import { PfRefusal } from '@polyforge/contract/host';
import { failure, PfError } from '@polyforge/kernel';
import { cellOutOfScope, type Cell } from '@polyforge/workspace';
import type { ReadAt } from './service.ts';

export function isProjectDeleted(result: unknown): boolean {
  return result instanceof PfRefusal && result.declined && result.code === 'CORE-410'
    && result.extra?.reason === 'PROJECT_DELETED';
}

export function projectDeletedFailure() {
  return failure(410, '项目已删除。', { reason: 'PROJECT_DELETED' });
}

export async function probeDeletedWorkItem(
  show: (at: ReadAt, ref: string, events?: boolean) => Promise<unknown>,
  at: ReadAt,
  ref: string,
  verify: () => void,
  hasCell?: (profile: string) => Promise<boolean>,
): Promise<never> {
  if (hasCell && !await hasCell(at.profile)) {
    verify();
    throw failure(403, cellOutOfScope);
  }
  const result = await show(at, ref, false);
  verify();
  if (isProjectDeleted(result)) throw projectDeletedFailure();
  throw failure(403, cellOutOfScope);
}

export async function cellOrDeleted(findCell: () => Promise<Cell>, probe?: () => Promise<never>): Promise<Cell> {
  try { return await findCell(); }
  catch (error) {
    if (probe && error instanceof PfError && error.httpStatus === 403) return probe();
    throw error;
  }
}
