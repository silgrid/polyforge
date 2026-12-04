// facts.ts — the station facts the config verbs read (polyforge#286 dev.29
// C4; Go: internal/polyforge/cli/config_workflows.go readDaemonFacts,
// stepsWritable). A steps.* write of a workspace yaml first needs the
// running station and its workflows dir (the lanes a written step id is
// checked against). The `pf workflows` listing is C7's (verbs/workflows,
// main-session ruling 12-04): its own copy reads the facts with no Cell
// stamp, the config writes read them stamped with the scope's Cell, as Go's
// ctx.configDaemon() did — so this module keeps its own reader.

import type { CliContext } from '../../kernel/context.ts';
import type { EngineTransport } from '../../kernel/op.ts';
import { callEngine } from '../../transport/index.ts';

/** The part of one GET /status read the workspace faces use (Go daemonFacts). */
export interface DaemonFacts {
  reachable: boolean;
  workflowsDir: string;
}

/** Go readDaemonFacts over one transport: the station's status, read once (a failed read answers reachable=false). */
export async function statusFacts(engine: EngineTransport): Promise<DaemonFacts> {
  let raw: Buffer;
  try {
    raw = await callEngine(engine, 'GET', '/status');
  } catch {
    return { reachable: false, workflowsDir: '' };
  }
  let dir = '';
  try {
    const st = JSON.parse(raw.toString('utf8')) as { workflows_dir?: unknown };
    if (typeof st?.workflows_dir === 'string') dir = st.workflows_dir;
  } catch {
    // an unreadable status names no workflows dir
  }
  return { reachable: true, workflowsDir: dir };
}

/**
 * Go readDaemonFacts(ctx): GET /status through the config verbs' client —
 * the Host socket, stamped with profile ("" = no Cell stamp: the listing's
 * own reads carry none).
 */
export function readDaemonFacts(cli: CliContext, profile: string): Promise<DaemonFacts> {
  return statusFacts(cli.engineFor(profile, cli.hostSocket()));
}

/** Go stepsWritable: a steps.* write needs the running station and its workflows dir. */
export function stepsWritable(f: DaemonFacts): { ok: boolean; reason: string } {
  if (!f.reachable) {
    return { ok: false, reason: 'the daemon is not reachable, so the step keys cannot be checked against its installed workflows; start the station (the workstation launcher runs it) and retry' };
  }
  if (f.workflowsDir === '') return { ok: false, reason: 'the daemon reports no workflows dir, so the step keys cannot be checked' };
  return { ok: true, reason: '' };
}
