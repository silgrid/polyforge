import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { scriptOf, type LaneStep } from '@polyforge/contract';
import { asPfError, errorText } from '@polyforge/kernel';
import { reapOrphans } from '@polyforge/session/host';
import type { ProjectSettings } from '@polyforge/settings';
import type { workflow } from '@polyforge/workflow/host';
import { capsuleDir, gitops, quarantineCapsule, type Snapshot } from '../index.ts';
import type { ticketAnswers } from './answers.ts';
import { ownerPaused } from './card-facts.ts';
import type { Link } from './connect.ts';
import { neverOpened, unmapped, type ticketProgress } from './progress.ts';
import type { revalidation } from './revalidate.ts';

export function runRecovery({ c, station, root, guard, claims, tools, starts, workspace }: Link, { progress, answers, checks, lanes, settings, signal }: {
  progress: ReturnType<typeof ticketProgress>; answers: ReturnType<typeof ticketAnswers>; checks: ReturnType<typeof revalidation>;
  lanes: ReturnType<typeof workflow>['lanes']; settings(project: string): Promise<Partial<ProjectSettings>>; signal: AbortSignal;
}) {
  const { cfg, hub: client, profile: hub } = c;
  const { bus, log } = station;
  const machine = cfg.machineID;
  const { lost, mayAttach } = progress, { parkOf, setAside } = answers;
  async function letGo(wi: string, opened: boolean) {
    const project = claims.projectOf(wi);
    if (!opened && project !== undefined) await lost(wi, project, neverOpened);
    claims.forget(wi);
  }
  return async function recoverRuns() {
    const tickets: string[] = [];
    if (existsSync(root)) for (const wi of readdirSync(root)) {
      if (wi.includes('.quarantined.')) continue;
      const dir = capsuleDir(root, wi);
      if (!existsSync(join(dir, 'ledger.jsonl'))) continue;
      await reapOrphans({ wi, daemonID: machine });
      tickets.push(wi);
    }
    await checks.verify(tickets, true);
    const pending = new Set(claims.pending());
    for (const wi of new Set([...tickets, ...pending])) {
      const session = claims.sessionID(wi);
      if (!session) continue;
      const dir = capsuleDir(root, wi);
      if (!existsSync(dir) && checks.released(wi).known) {
        pending.delete(wi);
        await letGo(wi, false);
        continue;
      }
      const opened = guard.ledger(wi)[0]?.change;
      const steps = opened?.kind === 'run.opened' ? opened.lane.header.steps : [];
      const files = ['LANE.md', ...(steps as readonly LaneStep[]).flatMap(step => step.brief ?? scriptOf(step) ?? [])];
      const missing = files.map(file => join(dir, 'lane', file)).find(path => !existsSync(path));
      if (!missing) continue;
      pending.delete(wi);
      if (!opened) await reapOrphans({ wi, daemonID: machine });
      let quarantine = '';
      const note = existsSync(dir) ? `lane snapshot missing: ${missing}` : `capsule missing: ${dir}`;
      await guard.discard(wi, () => { quarantine = quarantineCapsule(root, wi); });
      if (opened?.kind === 'run.opened') {
        try {
          const { lane_pin } = opened.lane as Snapshot;
          await lanes.snapshot(lane_pin.name, join(quarantine, 'lane'), lane_pin);
          const gitDir = join(cfg.dataDir, 'git', `${wi}.git`);
          const remoteURL = `${cfg.gitRemoteBase.replace(/\/$/, '')}/${wi}.git`;
          const opts = { workItemID: wi, username: wi, secret: session, gitDir, capsuleDir: quarantine, remoteURL };
          await gitops.clearIndexLocks(wi, gitDir, quarantine);
          const { err, pushed } = await gitops.commitPush(signal, opts, `Checkpoint ${wi} before parking`);
          if (err) throw err;
          await gitops.pushTaskWIP(opts, true, pushed);
        } catch (error) { log(`daemon: checkpoint ${wi} in ${quarantine}: ${errorText(error)}`); }
      }
      try {
        await client.sessionEnd(wi, { session_id: session, status: 'parked', note });
        await letGo(wi, !!opened);
        bus.publish(`run/${hub}/${wi}`, 'capsule_missing', { wi, note });
      } catch (error) {
        const refusal = asPfError(error);
        const stale = refusal?.code === 'CORE-403' && refusal.extra && JSON.parse(refusal.extra.text)?.reason === 'STALE_SESSION';
        if (refusal?.code === 'CORE-404' || stale) await letGo(wi, !!opened);
        log(`daemon: park ${wi}: ${errorText(error)}`);
      }
    }
    await guard.recover();
    for (const run of guard.list()) {
      const { wi, lane: { project } } = run;
      if (starts.submission(wi) && parkOf(run) === 'parked') { await setAside(wi); continue; }
      if (!c.plan().projects().includes(project)) {
        if (run.status === 'active') {
          await guard.apply(wi, { kind: 'decision', action: 'park', why: unmapped(project) }, run);
          await checks.verify([wi], true);
        }
      } else if (ownerPaused(guard, run) && !c.executionDisabled() && !station.disabled(workspace(project))) {
        if (await mayAttach(wi).catch(error => { log(errorText(error)); return false; })) await tools.resume(wi);
      }
    }
    for (const { wi, status } of guard.list()) if (status === 'active') guard.slots.readmitJob(`${hub}/${wi}`);
    for (const wi of pending) {
      if (guard.list().some(run => run.wi === wi)) continue;
      const project = claims.projectOf(wi);
      if (project === undefined) continue;
      const unread = await settings(project).then(() => undefined, errorText);
      if (unread === undefined) starts.launch({ wi, project });
      else starts.wait(wi, unread);
    }
  };
}
