# rehearse — the release rehearsal lane

A release fails late when something only a release exercises — packaging, signing,
images, the channel, a migration end to end — broke weeks before. This lane runs the
release procedure a repository declares, on its newest default-branch commit, every day
it changed and sooner when a release path changed, and stops before anything is
published. A red rehearsal is handed over like a red integration batch, and its known
reds hold a release back until they are fixed or waived. The `steps` array of its
`workflow.yaml` is the only execution order.

```
rehearse --> settle --> close
 (heavy)    (heavy)    (record)
```

**The declaration** is `.polyforge/rehearsal.json` on the repository's default branch
(the rehearsal contract: docs/reference/workflow-contract.md, "Release rehearsal"). The
lane reads `run` (the procedure: argv run from the repository's clone with
`PF_REHEARSAL_COMMIT` and `PF_REHEARSAL_OUT`; exit 0 green, 1 red, anything else an error;
a result file of schema `pf-rehearsal-result/1` naming every check) and `rerun` (the same
procedure for named checks only, used to judge a red). Its other keys — the release paths,
the capability a host needs, the environment probe, the daily time — are the trigger's.
A repository without the file is not rehearsed; a project with none rehearses nothing.

**A rehearsal** is a work item on this bundle. The rehearsal schedule files it (its attrs
`rehearsal_start` name why — daily, release_paths, environment, fix_landed — and carry the
environment fingerprint the schedule computed) or a person does;
`exclusive` holds a project to one unfinished rehearsal. It claims only on a host that has
the capability the declaration requires — the one that holds the release environment;
the procedure reads its credentials there itself and the lane never reads them.

**rehearse** pins each repository's default-branch head and runs the procedure there,
recording the commit (and the one the procedure built from it), the result and every
check, the landings since the last green rehearsal and the branch's active known reds.

**settle** hands the result over (`rehearsal.py handoff`):

- an active known red of the rehearsal source is left out of the verdict;
- a new failing check is re-run once alone at the head: passing, it is flaky — once; a
  check an earlier rehearsal judged flaky never is again. A rehearsal's check runs a long
  procedure on its own already, so there is no parallel control run;
- a real red is blamed on a landing by bisecting the landings since the last green
  rehearsal with `rerun`; one urgent fix ticket per culprit landing (on `develop`,
  relation `fixes` to the culprit's work item, `claim_for` its reporter), one of category
  `pre_existing` for a red the range start already had or with no start, one of category
  `env_or_flaky` for a rehearsal that could not judge its commit — each carrying its checks
  as attrs `known_red` (source `l3`, command `l3`, the check as the unit);
- the active known reds the run judged settle: `fixed` when every check passed,
  `not_fixed` when the fix landed in the range and a check is still red (a new fix ticket
  carries it to the same person).

A re-run is a rehearsal up to that check, so the command keeps every answer
(`artifacts/rehearse/reruns.json`) and goes on over several tool windows (exit 3).

**close** records the rehearsal as the wrap attr `rehearsal`: {result, branch, trigger,
repos: {repo: {commit, assembled_commit, version, from, covers, result, reason,
env_fingerprint, checks}}, flaky, culprits, fix_tickets, known_red, closed_at}. The next
rehearsal starts its range at the newest green one, and the trigger compares its commit and
its environment fingerprint. `covers` lists the commits the rehearsal vouches for: its head
and the first-parent commits before it back to the newest one that changed a release path;
a version ticket's release gate releases only a commit the latest green rehearsal lists.

Nothing in this lane asks anyone, and a red rehearsal never stops a landing.
