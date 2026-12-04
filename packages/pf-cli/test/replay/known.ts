// known.ts — what the replay knows ahead about runs it cannot replay (polyforge#286 dev.29 CR).
// Each entry names why: the recording (record_test.go) keeps argv, the env map runPf got, the config files
// under XDG_CONFIG_HOME/HOME and plain-path operands, and the exchanges with newFakeDaemon/cellFront — a run
// that also depended on anything else cannot be reproduced from it. Rules cover what the recording itself
// shows; the table names the rest, found by replaying the Go pf the recording came from
// (lanes/D29/CR/handoff.md). A run lands here for the recording's gap, never for the pf under test.

import type { RunRec } from './golden.ts';
import type { Skip, TestFacts } from './replay.ts';

/** Why a run cannot be replayed, by kind. */
export const WHY = {
  host: 'host-dependent: a full `pf doctor` report carries the host disk usage, the setup tools on PATH and other machine facts',
  dispatch: 'cmd/pf/main.go intercepts argv[0] daemon/aihub/supervise before cli.Run; the recording drove cli.Run in-process',
  utf8: 'argv is not valid UTF-8; the recording keeps U+FFFD in its place',
  atFile: 'an @file operand: its content is not in the recording (files keeps only operands that name a file by plain path)',
  lanes: 'test-built lane tree (workflow.yaml dirs, scenarios) and workspace .polyforge.yaml under a t.TempDir: not in the recording',
  workspace: 'test-built workspace tree (CLAUDE.md/AGENTS.md, scratch/, .polyforge/ entries) under a t.TempDir: not in the recording',
  diskState: 'test-built capsules, git repositories, clones and data dirs (doctor reads them): not in the recording',
  rawFake: 'a raw net.Listen fake (not newFakeDaemon/cellFront) answered the run: its exchanges are not in the recording',
  cwd: 'the run depends on its working directory (t.Chdir / the osGetwd seam): not in the recording',
  clock: 'the output is relative to the wall clock (an age or duration)',
  postState: 'the run writes a config file: the recording keeps the post-run copy, so the pre-run state is unknown',
  seam: 'package-variable seams set in-process (workstation image paths): no env or file equivalent',
  lock: 'the test process holds a flock (daemon.lock) for the run: not reproducible from the recording',
  symlink: 'a symlink under HOME (release/current) the test made: the recording keeps regular files only',
} as const;

/** Reasons the recording itself shows (no table entry needed). A skipped run still runs for the state it
 * leaves (a doctor --prune-* report the next run reads), except a server verb that would not return. */
export function ruleFor(run: RunRec): Skip | undefined {
  if (/disk watermark|setup tools/.test(run.stdout + run.stderr)) return { why: WHY.host, exec: true };
  const verb = run.argv[0];
  if (verb === 'daemon' || verb === 'aihub' || verb === 'supervise') return { why: WHY.dispatch, exec: false };
  if (run.argv.some((a) => a.includes('\uFFFD'))) return { why: WHY.utf8, exec: true };
  if (run.argv.some((a) => /^@(?:<tmp>|\/)/.test(a))) return { why: WHY.atFile, exec: true };
  return undefined;
}

interface Known {
  /** The whole test cannot be replayed. */
  test?: string;
  /** Only these runs cannot (run number → reason); the rest still count. */
  runs?: Record<number, string>;
}

function all(why: string): Known {
  return { test: why };
}

function runs(why: string, ...n: number[]): Known {
  return { runs: Object.fromEntries(n.map((i) => [i, why])) };
}

/** Tests and runs the rules do not cover, with why (grouped by their Go test file, cli/<group>_test.go). */
export const KNOWN: Record<string, Known> = {
  // components_version, verbs_components
  TestComponentsVerbRejectsSeedVersionMismatch: all(WHY.seam),
  TestComponentsVerbCancelAndStatus: all(WHY.seam),
  TestComponentsVerbCheckAnswersCurrentAndLatest: all(WHY.seam),
  TestComponentsVerbRollbackSwapsBackThroughTheFace: all(WHY.seam),
  TestComponentsVerbUpgradeThroughTheFace: all(WHY.seam),
  // config_workflows
  TestWorkflowsReadDegradesOneBrokenBundle: all(WHY.lanes),
  TestWorkflowsReadListsBundlesAndSteps: all(WHY.lanes),
  TestWorkflowsReadListsLaneFacts: all(WHY.lanes),
  TestWorkflowsReadReportsWriteGate: runs(WHY.lanes, 1),
  TestWorkflowsUsageGlobalJSONBeforeVerb: runs(WHY.lanes, 2),
  // config_workspace
  TestConfigWorkspaceReadsDeclaredChainsMemoryPolicy: all(WHY.lanes),
  TestConfigWorkspaceRefusesLegacySections: all(WHY.lanes),
  TestConfigWorkspaceReportsDeclaredEmptyList: all(WHY.lanes),
  TestConfigWorkspaceReportsOnlyDeclaredValues: all(WHY.lanes),
  TestConfigWorkspaceUnreachableReportsIncomplete: all(WHY.lanes),
  // doctor_repos, doctor_workspace
  TestRepoClonesWarnOnlyNotInHarness: runs(WHY.symlink, 2),
  TestDoctorMemoryPolicyWarnsUntilInit: runs(WHY.workspace, 2),
  TestDoctorNotesLayoutOutdatedWarns: runs(WHY.workspace, 2),
  TestDoctorWorkspaceAgentsNotes: runs(WHY.workspace, 2, 5),
  TestDoctorWorkspaceLayoutCleanPasses: runs(WHY.workspace, 1),
  TestDoctorWorkspaceNotesWithoutLayoutWarns: runs(WHY.workspace, 2),
  TestInitVerb: runs(WHY.workspace, 1, 2, 3),
  // file_create_acceptance_carrier, file_create_infer
  TestFileCreateAcceptanceCarrierAdvisory: runs(WHY.lanes, 1, 2),
  TestFileCreateAcceptanceCarrierJSONOutputUnchanged: all(WHY.lanes),
  TestFileCreateInferenceMultiProjectAsksForFlag: all(WHY.cwd),
  TestFileCreateInferenceNestedWorkspacesAskForFlag: all(WHY.cwd),
  TestFileCreateInferenceSingleProject: all(WHY.cwd),
  // pf27_queue_analysis, pf27_submit_analysis, submit_acceptance
  TestPF27QueueAnalysisMarkFollowsTheLaneAcceptance: all(WHY.lanes),
  TestPF27SubmitAnalysisCheck: runs(WHY.lanes, 7),
  TestW460SubmitAcceptanceCheck: runs(WHY.lanes, 7),
  // verbs_config, verbs_task, verbs_workflow
  TestStepsCandidateRefusedByLoader: all(WHY.lanes),
  TestStepsChainUnsetFallsBack: runs(WHY.lanes, 2),
  TestStepsChainWriteRefusesStaleSha: all(WHY.lanes),
  TestStepsWriteRefusesAStaleKey: runs(WHY.lanes, 1, 2),
  TestTaskListAndShowRender: runs(WHY.clock, 1),
  TestQueueListsWorkItemsOnMissingLanes: runs(WHY.lanes, 1, 2),
  TestW433ValidateJudgesTheWorkspaceLaneSet: all(WHY.lanes),
  TestW433ValidateRefusesANonLaneUnderTheUserLaneRoot: runs(WHY.lanes, 4),
  TestWorkflowValidateJudgesLanes: runs(WHY.lanes, 1, 2, 3, 4),
  // w17_routed_placement, w18_routed_reads
  TestW17AcceptanceCarrierAdvisoryOnTheNamedCell: all(WHY.rawFake),
  TestW17DefaultOnlyProjectRefusedOnTheRoutedCell: runs(WHY.rawFake, 4),
  TestW17FileCreatePlacesThroughTheRoutedCell: all(WHY.rawFake),
  TestW17RecallRememberPlaceThroughTheRoutedCell: all(WHY.rawFake),
  TestW18InitWritesTheRoutedCellsPolicyFile: { runs: { 1: WHY.postState, 3: WHY.rawFake } },
  TestW18MsgContactsReadTheRoutedCellsMapping: all(WHY.rawFake),
  TestW18QueueMergesTheRoutedCellsMapping: all(WHY.rawFake),
  TestW18SubmitAcceptanceCheckReadsTheRoutedMapping: all(WHY.rawFake),
  TestW18ValidateJudgesTheRoutedCellsLaneSet: all(WHY.rawFake),
  TestW18WorkflowsListsTheRoutedCellsMapping: runs(WHY.rawFake, 1, 2, 3, 4),
  // w286_*
  TestW286CheckModelsAndProtectedStops: all(WHY.lanes),
  TestW286ScenarioPathsAreAbsolute: all(WHY.lanes),
  TestW286ShowAnUnreadableLaneFile: runs(WHY.lanes, 1, 2, 3, 4),
  TestW286ShowFileKindsAreOneLevel: all(WHY.lanes),
  TestW286ValidateJudgesADraftMirrorAsAUserLane: all(WHY.lanes),
  TestW286WorkflowsCheckPassesTheNotesLane: all(WHY.lanes),
  TestW286WorkflowsCheckRules: all(WHY.lanes),
  TestW286WorkflowsCheckSymlinkAndRefusals: runs(WHY.lanes, 1, 2),
  TestW286WorkflowsEffectiveChainsReadTheHostCatalog: all(WHY.lanes),
  TestW286WorkflowsShowBuiltinMirrorAndRefusals: runs(WHY.lanes, 1, 3, 4, 5),
  TestW286WorkflowsShowUserLane: all(WHY.lanes),
  TestW286WorkflowsSimulateRefusals: runs(WHY.lanes, 3, 4),
  TestW286WorkflowsSimulateRunsScenarios: all(WHY.lanes),
  // w291_shared_workspace, w350_migrate_lock, w350_resolver
  TestW291ConfigSetNotesAnUnmappedStepProject: all(WHY.lanes),
  TestW291ContactsAndTasksListEveryCell: all(WHY.rawFake),
  TestW291CwdReadsAnswerTheUnion: all(WHY.rawFake),
  TestW291InitWritesEveryCellsFile: runs(WHY.postState, 1),
  TestW291QueueListsEveryCellOfTheDirectory: all(WHY.rawFake),
  TestW350MigrateHoldsTheHostLock: all(WHY.lock),
  TestW291ConfigScopeInSharedDirectory: runs(WHY.rawFake, 1, 2, 3, 4),
  TestW291DiskIndexAmbiguity: all(WHY.rawFake),
  TestW291InferenceBindsTheOnlyProject: all(WHY.rawFake),
  TestW291SessionRoleRequestReachesEveryCell: all(WHY.rawFake),
  TestW291SharedCwdRoutesByProject: all(WHY.rawFake),
  TestW291SharedCwdWithoutProjectIsRefused: all(WHY.rawFake),
  TestW350UnreadableIndexFailsBusinessClosed: runs(WHY.rawFake, 1, 2, 3),
  // w36_by_key, w433_lane_set_wiring, w516_lane_acceptance
  TestW36ConfigWritesTheByLeaf: runs(WHY.lanes, 1, 2, 3, 4),
  TestW433ConfigSetJudgesTheWorkspaceLaneSet: all(WHY.lanes),
  TestW516FileCreateCarrierHintFollowsTheLaneAcceptance: all(WHY.lanes),
  TestW516QueueFollowsTheLaneAcceptance: all(WHY.lanes),
  TestW516SubmitFollowsTheLaneAcceptance: runs(WHY.lanes, 1),
  // w521_*, w72_file_create_analysis, w78_params
  TestW521ConfigWorkspaceReportsSkip: all(WHY.lanes),
  TestW521ConfigSetSkip: runs(WHY.lanes, 1, 2, 3, 4, 5, 6),
  TestW521WorkflowsReportSkippableAndSkip: all(WHY.lanes),
  TestW72FileCreateAnalysisNoticeJSON: all(WHY.lanes),
  TestW72FileCreateAnalysisNoticeOnDaemonDown: all(WHY.lanes),
  TestW72FileCreateEnqueuesAnalysis: all(WHY.lanes),
  TestW72FileCreateSkipsAnalysisWhenExempt: runs(WHY.lanes, 1, 2),
  TestW78ConfigSetStepParam: runs(WHY.lanes, 1, 2, 3, 4, 5),
  TestW78ConfigWorkflowsParams: all(WHY.lanes),
  TestW78ConfigWorkspaceParams: all(WHY.lanes),
};

/** The verb and its first operand, past the global flags. */
function verbOf(argv: readonly string[]): [string, string] {
  let i = 0;
  while (i < argv.length && (argv[i] as string).startsWith('-')) i += ['--profile', '--server', '--config', '--socket'].includes(argv[i] as string) ? 2 : 1;
  return [argv[i] ?? '', argv[i + 1] ?? ''];
}

const CUT_VERBS: Record<string, string> = {
  profile: 'O1 (cell/profile lose their CLI shell)',
  cell: 'O1 (cell/profile lose their CLI shell; `cell rotate-key` hangs on O-a)',
  migrate: 'D6 (old-format migration)',
  components: '§1.5 (daemon/supervise/components/migrate deleted)',
  daemon: '§1.5 (daemon/supervise/components/migrate deleted)',
  supervise: '§1.5 (daemon/supervise/components/migrate deleted)',
};

/**
 * Runs of what dev.29 deletes (PFTS cut-list), not applicable to the TS pf: off for the Go pf, on for the TS
 * pf (run.ts --cut; replay.test.ts by default). Best effort — the T lane owns the allowed-difference list.
 */
export function cutFor(run: RunRec): Skip | undefined {
  const [verb, sub] = verbOf(run.argv);
  const cut = (what: string): Skip => ({ why: `not in the TS pf: cut-list ${what}`, exec: true });
  if (Object.hasOwn(CUT_VERBS, verb)) return cut(CUT_VERBS[verb] as string);
  if (verb === 'help' && Object.hasOwn(CUT_VERBS, sub)) return cut(CUT_VERBS[sub] as string);
  if ((verb === 'help' && sub === '') || verb === '') return cut('§1.5 (the verb list loses the deleted verbs)');
  if (verb === 'config' && (sub === 'migrate' || sub === 'reload')) return cut('D6/M5 (config migrate, config reload)');
  if (verb === 'watch' && (sub === 'decisions' || sub === 'dismiss')) return cut('D1 (decision stream)');
  if (verb === 'watch' && run.argv.some((a) => a.startsWith('--demand'))) return cut('D4 (summarize, --demand)');
  if (verb === 'ops' && (sub === 'role' || sub === 'shutdown')) return cut('D3/R2 (ops role, ops shutdown)');
  if (verb === 'ops' && (sub === 'models' || sub === 'unclassified')) return cut('Y1/Y2 (ops models, ops unclassified: deferred)');
  if (verb === 'task' && sub === 'spawn') return cut('D10 (task spawn)');
  if (verb === 'msg' && (sub === 'analyze' || sub === 'prompt')) return cut('D2 (msg analyze/prompt)');
  if (verb === 'submit' && run.argv.some((a) => a.startsWith('--adopt-capsule'))) return cut('D5 (v0.2 adopt)');
  if (verb === 'doctor') {
    if (run.argv.some((a) => a === '--harness' || a.startsWith('--prune-chat-state'))) return cut('D7 (doctor legacy rows: claude statusline, pi package, chat leftovers)');
    if (run.argv.some((a) => a.startsWith('--fix-harness-prompts'))) return cut('Y3 (prompt hygiene rows)');
    if (run.argv.some((a) => a.startsWith('--fix-install-layout'))) return cut('§2 (doctor_layout deleted with components/supervisor)');
  }
  return undefined;
}

/** The facts for one test; cut = also skip what the TS pf no longer has (cutFor). */
export function factsFor(name: string, cut = false): TestFacts {
  const facts: TestFacts = { skipRule: cut ? (run) => ruleFor(run) ?? cutFor(run) : ruleFor };
  const k = KNOWN[name];
  if (k?.test) facts.unreplayable = k.test;
  if (k?.runs) facts.skipRuns = new Map(Object.entries(k.runs).map(([n, why]) => [Number(n), { why, exec: true }]));
  return facts;
}
