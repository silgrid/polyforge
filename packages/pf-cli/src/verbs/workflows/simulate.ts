// simulate.ts — `pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]` (polyforge#286 dev.29 D2e;
// Go: internal/polyforge/cli/verbs_workflow_simulate.go): runs a lane's test scenarios through the real execution
// driver over in-process stub steps in a temporary capsule (@polyforge/pf-engine/simulate) and prints each run's
// timeline. The lane directory is judged like `pf workflows validate` judges it (loadLaneDir: a draft mirror is the
// user lane it will become) and must load; a scenario whose expect does not hold — or that is invalid, or that hits
// a bound — fails the run (exit 1, the document still printed).
//
// Reachability: CLI only — it starts no station, reaches no aihub, touches no repository and runs no lane script or
// proof command (a step's result is the scenario's word); a step agent is refused like every management verb
// (stepctx), and it adds no station or aihub route.

import { statSync } from 'node:fs';
import { go, type GoType } from '@polyforge/pf-core/contract';
import { asLoadError, ContractVersion, GoPathError } from '@polyforge/pf-core/workflow';
import * as simulate from '@polyforge/pf-engine/simulate';
import { parseCommandArgs, type CliContext, type FlagSet } from '../../kernel/index.ts';
import { emitJSON, goAbs, loadLaneDir, onlyFlags, stringFlag, Wrapped } from './common.ts';
import { errorText } from '@polyforge/pf-core/errors';

/** simulateDoc is `pf workflows simulate`'s document. */
export interface SimulateDoc {
  ok: boolean;
  contract: number;
  lane: string;
  dir: string;
  source: string;
  scenarios: simulate.Result[];
}
export const SimulateDocT: GoType<SimulateDoc> = go.struct<SimulateDoc>('cli.simulateDoc', () => [
  go.field('ok', go.bool),
  go.field('contract', go.int),
  go.field('lane', go.string),
  go.field('dir', go.string),
  go.field('source', go.string),
  go.field('scenarios', go.slice(simulate.ResultT)),
]);

/** os.Stat with Go's error text. */
function goStat(p: string): { isDir: boolean } {
  try {
    return { isDir: statSync(p).isDirectory() };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (typeof err?.code !== 'string') throw e;
    throw new GoPathError('stat', p, err.code, err.errno);
  }
}

/** runWorkflowsSimulate is `pf workflows simulate` (args: what follows `simulate`). */
export async function runWorkflowsSimulate(cli: CliContext, fs: FlagSet, args: string[]): Promise<void> {
  const rest = parseCommandArgs(fs, args);
  onlyFlags(fs, 'workflows simulate', 'scenario', 'auto');
  if (rest.length !== 1) throw new Error(`workflows simulate: name one lane directory, got ${rest.length} argument(s)`);
  const doc = await workflowsSimulateFor(cli, rest[0]!, { scenario: stringFlag(fs, 'scenario'), auto: fs.lookup('auto')!.value.string() === 'true' });
  emitJSON(cli, SimulateDocT, doc);
  if (!doc.ok) throw new Error(`workflows simulate: ${doc.scenarios.filter((r) => !r.ok).length} of ${doc.scenarios.length} scenario(s) failed — see the report above`);
}

/**
 * `pf workflows simulate <lane-dir> [--scenario <file|dir>] [--auto]` without argv (the station's, F1): the document;
 * ok false names failed scenarios.
 */
export async function workflowsSimulateFor(cli: CliContext, laneDir: string, opts: { scenario?: string; auto: boolean }): Promise<SimulateDoc> {
  let scenarioArg = opts.scenario ?? '';
  const auto = opts.auto;
  if (scenarioArg === '' && !auto) throw new Error('workflows simulate: name the scenarios to run: --scenario <file|dir>, --auto, or both');
  const dir = goAbs(cli.cwd, laneDir);
  let isLaneDir = false;
  try {
    isLaneDir = goStat(dir).isDir;
  } catch {
    isLaneDir = false;
  }
  if (!isLaneDir) throw new Error(`workflows simulate: ${laneDir} is not a lane directory`);
  let sl;
  try {
    sl = await loadLaneDir(cli, dir);
  } catch (e) {
    throw new Wrapped(`workflows simulate: ${errorText(e)}`, e);
  }
  const lerr = asLoadError(sl.dir, sl.errors);
  if (lerr !== null || sl.lane === null) {
    throw new Error(`workflows simulate: the lane does not load, so it cannot run (\`pf workflows validate\` prints every defect): ${lerr === null ? '<nil>' : lerr.message}`);
  }
  const lane = sl.lane;
  const runs: simulate.Result[] = [];
  const bg = new AbortController().signal;
  if (scenarioArg !== '') {
    scenarioArg = goAbs(cli.cwd, scenarioArg);
    let files = [scenarioArg];
    let st: { isDir: boolean };
    try {
      st = goStat(scenarioArg);
    } catch (e) {
      throw new Wrapped(`workflows simulate: --scenario ${scenarioArg}: ${errorText(e)}`, e);
    }
    if (st.isDir) {
      try {
        files = simulate.loadDir(scenarioArg);
      } catch (e) {
        throw new Wrapped(`workflows simulate: --scenario ${scenarioArg}: ${errorText(e)}`, e);
      }
    }
    for (const f of files) {
      let sc: simulate.Scenario;
      try {
        sc = simulate.load(f);
      } catch (e) {
        runs.push({
          name: simulate.scenarioName(f), file: f, auto: '', ok: false, error: 'the scenario does not load: ' + errorText(e), final: '', steps: [],
          asks: 0, rewinds: 0, timeline: [], expect: null, mismatches: [],
        });
        continue;
      }
      runs.push(await simulate.run(bg, lane, sc));
    }
  }
  if (auto) {
    for (const sc of simulate.auto(lane)) runs.push(await simulate.run(bg, lane, sc));
  }
  return { ok: runs.every((r) => r.ok), contract: ContractVersion, lane: lane.name, dir: sl.dir, source: sl.source, scenarios: runs };
}
