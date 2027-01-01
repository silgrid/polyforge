import type { ScriptProgress, ScriptRecordLog } from '@polyforge/contract';
import { readScriptProgress, readScriptRecordLog, type Guard } from '@polyforge/workflow/host';

export type ScriptProgressGuard = Pick<Guard, 'get' | 'ledger' | 'dir'>;

export type ScriptProgressScope = {
  resolve(hub: string, project: string): { guard: ScriptProgressGuard; project: string } | undefined;
  fail(status: 400 | 404, message: string): Error;
};

function parseRound(raw: string | null, fail: ScriptProgressScope['fail']): number | undefined {
  if (raw === null) return undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw fail(400, 'Expected positive round');
  return Number(raw);
}

export function scriptProgressAnswer(
  scope: ScriptProgressScope,
  wi: string,
  query: URLSearchParams,
): ScriptProgress | ScriptRecordLog {
  const hub = query.get('hub') ?? '';
  const project = query.get('project') ?? '';
  const resolved = scope.resolve(hub, project);
  if (!resolved) throw scope.fail(404, 'Unknown project');
  let run: ReturnType<ScriptProgressGuard['get']>;
  try { run = resolved.guard.get(wi); } catch { throw scope.fail(404, `Run not open: ${wi}`); }
  if (run.lane.project !== resolved.project) throw scope.fail(404, 'Unknown run');
  const step = query.get('step') ?? '';
  if (!step) throw scope.fail(400, 'Expected step');
  const round = parseRound(query.get('round'), scope.fail);
  const dir = resolved.guard.dir(run.wi);
  const ledger = resolved.guard.ledger(run.wi);
  const recordId = query.get('record') ?? undefined;
  const value = recordId
    ? readScriptRecordLog(dir, run, ledger, { step, recordId, round })
    : readScriptProgress(dir, run, ledger, step, round);
  if (!value) throw scope.fail(404, recordId ? 'Unknown script record' : 'Unknown script step');
  return value;
}
