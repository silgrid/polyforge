package test

// cut_obsolete_test.go: the black-box tests whose SUBJECT is a feature
// dev.29 cuts ("随删减作废"; main-session ruling 12-04, polyforge#286 T0).
// PFTS plan-test §1.1 counted twelve obsolete tests before the cut list
// existed (obsolete_test.go); these are the ones the cut list (cut-list
// D/Y/O ids, TS-SPLIT §9.1 K/R ids, BRIEF R2, owner rulings) retires on
// top. Like the twelve they are skipped against the TS pf or the TS
// station only and still run against the Go build of this tree; the G2
// report counts the two lists apart.
//
// Each entry names its cut, the conformance/allowed-diffs.json ids that
// register the difference (TestCutObsoleteRegistryHolds checks every entry
// names at least one and every id exists there), and
// where the behaviors it asserted on the side — the kept ones — are
// still covered ("kept").
//
// Each listed test calls skipCutUnderTS(t) as its first statement.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// cutObsolete is one retired test's record.
type cutObsolete struct {
	cut   string   // the cut: a cut-list / TS-SPLIT / BRIEF / owner-ruling id
	diffs []string // its allowed-differences ids (conformance/allowed-diffs.json)
	kept  string   // where its incidental, kept assertions are covered ("—" = none)
}

// cutObsoleteUnderTS names each test retired with a cut feature.
var cutObsoleteUnderTS = map[string]cutObsolete{
	// D6: `pf config migrate`, `pf migrate cell-layout`
	"TestW286MigrateConvergesAndNoOp":    {"cut-list D6", []string{"A-C4-5"}, "—"},
	"TestW286MigrateMovesValues":         {"cut-list D6", []string{"A-C4-5"}, "—"},
	"TestW286MigrateRefusesDisagreement": {"cut-list D6", []string{"A-C4-5"}, "—"},
	"TestW348MigrationPlanAndApplyPreserveIdentity": {"cut-list D6", []string{"A3"},
		"the cells/default layout (daemon-id, machine-key, layout-version): TestW348OldLayoutIsRefusedAtStartup; pf-core test/layout-datadir.test.ts"},
	"TestW348MigrationKill9DuringApplyConverges":              {"cut-list D6", []string{"A3"}, "as TestW348MigrationPlanAndApplyPreserveIdentity"},
	"TestW348MigrationRollbackInsideWindow":                   {"cut-list D6", []string{"A3"}, "as TestW348MigrationPlanAndApplyPreserveIdentity"},
	"TestW348RestoreBackupNeedsConfirmation":                  {"cut-list D6", []string{"A3"}, "—"},
	"TestW348RollbackRefusedAfterTheHostServedMigratedLayout": {"cut-list D6", []string{"A3"}, "as TestW348MigrationPlanAndApplyPreserveIdentity"},
	"TestW350D1ReapplyKeepsPostMigrationWrites":               {"cut-list D6", []string{"A3"}, "—"},
	"TestW350D1RollbackKeepsPostMigrationWrites":              {"cut-list D6", []string{"A3"}, "—"},
	"TestW350D1MigrationHoldsHostLock":                        {"cut-list D6", []string{"A3"}, "— (the Go daemon.lock is not ported: pf-core src/layout/datadir.ts)"},

	// D10: `pf task spawn` (tasks come from the analysis queue only)
	"TestW40TaskVerbFamilyAndUnsupportedArgs": {"cut-list D10", []string{"C5-2"}, "`pf task list` answers: TestW123TaskListPromptSummary"},
	"TestW40TaskSpawnRefusesPathSelector":     {"cut-list D10", []string{"C5-2"}, "—"},
	"TestW40TaskBudgetCeilingsRefused":        {"cut-list D10", []string{"C5-2"}, "—"},
	"TestW40TaskNamedModelKeyRefusal": {"cut-list D10", []string{"C5-2"},
		"no task candidate refused naming the keys: pf-core test/config-compose.test.ts:495 (TS unit)"},
	"TestW40TaskYamlBudgetKeyRefused": {"cut-list D10", []string{"C5-2"},
		"steps.<p>.task takes models only: pf-core test/config-compose.test.ts:470 (TS unit)"},
	"TestW40TaskSpawnReturnsIDAndIsListed": {"cut-list D10", []string{"C5-2"},
		"id shape: pf-engine test/task/task.test.ts:47; list/show of a stored task: TestW123TaskListPromptSummary; a live task listed: pf-station test/analysis/assembly.test.ts:14 (TS unit)"},
	"TestW40TaskZeroConfigDefaultFallback": {"cut-list D10", []string{"C5-2"},
		"steps.<p>.default.models serves a task: pf-core test/config-compose.test.ts:481 (TS unit)"},
	"TestW167CallerIDSource":                   {"cut-list D10", []string{"C5-2"}, "PF_USER_ID over the file's user_id: TestW167CallerIDEnvWinsOverTheFile"},
	"TestW167HumanMemberReporter":              {"cut-list D10", []string{"C5-2"}, "— (the reporter resolution at spawn goes with D10: pf-station src/analysis/tasks.ts:4-5)"},
	"TestW167IncludeCallerResolvesDaemonOwner": {"cut-list D10", []string{"C5-2"}, "the AIHub's default member list: internal/aihub/server/contacts_e2e_test.go:38,120 (AIHub stays Go)"},
	"TestW167ReporterMachineFallbacks": {"cut-list D10", []string{"C5-2"},
		"a legacy stored record reads machine: TestW167LegacyRecordReadsMachine (split off); pf-station test/analysis/tasks.test.ts:37"},
	"TestW167ReporterSnapshotSurvivesRenameAndOutage": {"cut-list D10", []string{"C5-2"},
		"task list answers with the AIHub down, stored reporter kept: TestW167TaskListAnswersWithAihubDown"},
	"TestW167SpawnSucceedsWithAihubDown": {"cut-list D10", []string{"C5-2"}, "—"},
	"TestW286TaskLaneFallsToTheHostCatalogDefault": {"cut-list D10", []string{"C5-2"},
		"[step_tiers] default and its live reload: TestW286HostCatalogGovernsDispatchAndReloadsLive; task side: pf-core test/config-compose.test.ts:646 (TS unit)"},
	"TestW348TasksDoNotTakeJobSlots": {"cut-list D10", []string{"C5-2"},
		"task slots apart from job slots: pf-station test/resources/slots.test.ts:42, pf-engine test/task/manager.test.ts:232 (TS unit); `config set … --host` live: TestW3ConfigReloadLiveCapAndOutcomes"},
	"TestW350D4RunningTaskBlocksPendingSwitch": {"cut-list D10", []string{"C5-2"},
		"a running task keeps the Cell busy: pf-station test/analysis/tasks.test.ts:187 (TS unit); the pending switch: TestW348KeyRotationDrainsAndSwitchesAfterIdle"},
	"TestW350D4PendingRefusesNewTaskSpawn": {"cut-list D10", []string{"C5-2"},
		"draining after a rotation: TestW348KeyRotationDrainsAndSwitchesAfterIdle; no new task while pending: pf-station test/analysis/tasks.test.ts:167 (TS unit)"},
	"TestW350D5DisabledCellRefusesTaskSpawn": {"cut-list D10", []string{"C5-2"},
		"execution_disabled reason: TestW350D5DisabledCellRefusesResume; data plane served: TestW348NoWorkspaceCellServesDataPlaneWithExecutionDisabled; no task: pf-station test/analysis/queue.test.ts:98 (TS unit)"},

	// Y1: model health (`pf ops models`, the doctor row, the station's model-health file and events)
	"TestW14ModelsRouteReadOnly":           {"cut-list Y1", []string{"C5-1"}, "405 for a non-GET on a GET route: pf-station test/routes/router.test.ts:139 (TS unit)"},
	"TestW14ProfileTableAndAttribution":    {"cut-list Y1", []string{"C5-1"}, "—"},
	"TestW14WarningDoesNotReorderDispatch": {"cut-list Y1", []string{"C5-1"}, "the first dispatch takes the owner's list head: TestW33ConfigEditGovernsNextDispatch"},
	"TestW14DoctorModelHealthRow": {"cut-list Y1", []string{"C8-2"},
		"the --json doctor document, a warn row keeps ok and the exit: TestW113DoctorHealthyMachine; --harness subset and the down-daemon skip: pf-cli test/verbs-doctor/cells.test.ts:97,136 (TS unit)"},
	"TestW14OpsStatusModelHealthSummary": {"cut-list Y1", []string{"T0FIX-1"}, "— (the summary line itself is the cut: no model_health on /status)"},
	"TestW14ModelUnhealthyEdgeTriggered": {"cut-list Y1", []string{"T0FIX-2"}, "— (the model_unhealthy event is the cut)"},
	"TestW14ModelHealthFileRebuild":      {"cut-list Y1", []string{"T0FIX-3"}, "— (cells/<p>/model-health.json is the cut)"},

	// D4: the summarize lane, `pf watch --demand`
	"TestW224FailedCallWalksToTheNextCandidate":   {"cut-list D4", []string{"C6-W1"}, "a running item's full snapshot: TestW11RemoteProgressQueryRelaysSnapshot"},
	"TestW224InFlightCallDoesNotStallTheSnapshot": {"cut-list D4", []string{"C6-W1"}, "—"},
	"TestW224RestartReArmsFresh":                  {"cut-list D4", []string{"C6-W1"}, "a kill -9 restart re-dispatches: TestV1S08DaemonRestart"},
	"TestW224MarkedPollArmsTheLane": {"cut-list D4", []string{"C6-W1"},
		"a step agent's `pf watch --once` is not refused: TestW348StepAgentNamingAnotherCellIsRefused; pf-station test/guard/guard.test.ts:60 (TS unit)"},
	"TestW33SummarizeLaneReadsLive": {"cut-list D4", []string{"C6-W1"},
		"a hand edit + reload applies live: TestW286HostCatalogGovernsDispatchAndReloadsLive, TestW33ConfigEditGovernsNextDispatch"},

	// D1: the Host decision feed
	"TestW348DecisionFeedCarriesTheWorkRef": {"cut-list D1", []string{"C6-W1"},
		"a named Cell's parked job on /status and its watch snapshot: TestW348FollowUpUsesPFProfileNotTheCwd (rewritten)"},

	// O1 / Y4 / owner O-a: the `pf cell` CLI shell (the lifecycle is the UI's)
	"TestW348CleanupLeavesNothingRoutable": {"cut-list Y4 + O1", []string{"A-C4-6"},
		"a removed Cell is not routable, its state kept: TestW348RemovedCellKeepsStateAndRestoreIdentityIsChecked (rewritten: file gone + reload)"},
	"TestW348RotateKeyVerifiesBeforeWriting": {"owner 12-04 O-a (no `pf cell rotate-key`)", []string{"A-C4-6", "A-C4-8"},
		"verify-before-write, DAEMON-409, no key echoed: TestW348VerifyKeyRouteRefusesAnotherUser; same-user rotation drains then switches: TestW348KeyRotationDrainsAndSwitchesAfterIdle; another user in place: TestW348UserChangeIsRefusedRequiringANewProfile"},

	// TS-SPLIT §9.1 K-2 / K-3: `pf config workspace --cwd`, `--expect-state`
	"TestW22DeclaredStepCandidates": {"TS-SPLIT K-2", []string{"A-C4-5"},
		"the effective chain: `pf workflows --cwd` replay pf-cli test/verbs-workflows/replay.test.ts:67 (G1)"},
	"TestW22WorkspaceSummarizeRead": {"TS-SPLIT K-2", []string{"A-C4-5"},
		"the [summarize] values in config list: TestW286SummarizeTableIsOnlySource, TestW286SummarizeOptionalDefaults"},
	"TestW22APIKeyDiffIsChangedOnly": {"TS-SPLIT K-3", []string{"A-C4-4"}, "api_key is write-only in config output: TestW3ConfigAPIKeyWriteOnly"},

	// cut-list §1.5: `pf daemon`
	"TestW113HelpDaemonTeachesNewContract": {"cut-list §1.5", []string{"A3"}, "—"},

	// cut-list D7 / C8: the doctor rows whose object is gone
	"TestW218DoctorPrerequisitesRowWarns": {"cut-list D7 (C8)", []string{"C8-2"},
		"the {ok, checks[]} document with no config: TestW113DoctorUnloadableConfig, TestW113DoctorHealthyMachine"},
}

// skipCutUnderTS skips t with its cut when the run tests a TS
// implementation (tsUnderTest).
func skipCutUnderTS(t *testing.T) {
	t.Helper()
	c, ok := cutObsoleteUnderTS[t.Name()]
	if !ok {
		t.Fatalf("skipCutUnderTS: %s is not on the cut list (cut_obsolete_test.go)", t.Name())
	}
	if tsUnderTest() {
		t.Skip("CUT (随删减作废): " + c.cut + " " + strings.Join(c.diffs, ","))
	}
}

// TestCutObsoleteRegistryHolds pins the registry: every entry is a test of
// this package whose first statement is skipCutUnderTS(t), names its cut
// and where its kept assertions went, cites only allowed-difference ids
// conformance/allowed-diffs.json has, and is not one of plan-test's twelve;
// no other test calls skipCutUnderTS. A test that keeps running but takes a
// per-implementation shape names its difference in a comment, "allowed
// difference <id>" (or "allowed differences <id>, <id>"): every id so named
// in this package must be registered too.
func TestCutObsoleteRegistryHolds(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "conformance", "allowed-diffs.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Diffs []struct {
			ID string `json:"id"`
		} `json:"diffs"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("conformance/allowed-diffs.json: %v", err)
	}
	known := map[string]bool{}
	for _, d := range doc.Diffs {
		known[d.ID] = true
	}
	files, err := filepath.Glob("*_test.go")
	if err != nil {
		t.Fatal(err)
	}
	head := regexp.MustCompile(`(?m)^func (Test\w+)\(t \*testing\.T\) \{\n\s*(.*)\n`)
	mention := regexp.MustCompile(`allowed[ -]differences?\s+((?:[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)(?:,\s*(?:and\s+)?[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)*)`)
	idTok := regexp.MustCompile(`[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*`)
	declared, callers := map[string]bool{}, map[string]bool{}
	var bad []string
	for _, f := range files {
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range mention.FindAllStringSubmatch(string(src), -1) {
			for _, id := range idTok.FindAllString(m[1], -1) {
				if strings.ContainsAny(id, "0123456789") && !known[id] {
					bad = append(bad, f+": names allowed difference "+id+", which is not in conformance/allowed-diffs.json")
				}
			}
		}
		for _, m := range head.FindAllStringSubmatch(string(src), -1) {
			declared[m[1]] = true
			if strings.TrimSpace(m[2]) == "skipCutUnderTS(t)" {
				callers[m[1]] = true
			}
		}
	}
	for name, c := range cutObsoleteUnderTS {
		switch {
		case !declared[name]:
			bad = append(bad, name+": no such test")
		case !callers[name]:
			bad = append(bad, name+": does not start with skipCutUnderTS(t)")
		}
		if _, dup := obsoleteUnderTS[name]; dup {
			bad = append(bad, name+": already one of plan-test's twelve (obsolete_test.go)")
		}
		if c.cut == "" || c.kept == "" {
			bad = append(bad, name+": names no cut or no kept-assertion note")
		}
		for _, id := range c.diffs {
			if !known[id] {
				bad = append(bad, name+": allowed difference "+id+" is not in conformance/allowed-diffs.json")
			}
		}
		if len(c.diffs) == 0 {
			bad = append(bad, name+": registers no allowed difference (conformance/allowed-diffs.json)")
		}
	}
	for name := range callers {
		if _, ok := cutObsoleteUnderTS[name]; !ok {
			bad = append(bad, name+": calls skipCutUnderTS but is not on the list")
		}
	}
	sort.Strings(bad)
	if len(bad) > 0 {
		t.Fatalf("the cut registry and the tests disagree:\n  %s", strings.Join(bad, "\n  "))
	}
}
