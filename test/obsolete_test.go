package test

// obsolete_test.go: the black-box tests the dev.29 TS rewrite retires
// (polyforge#286 PFTS plan-test §1.1: "作废 12 个"). Their subject does
// not exist in dev.29 — the tmux-supervised `pf daemon ensure` loop, the
// bare-metal install.sh — so against the TS pf or the TS station they are
// skipped with their reason, and nothing else may be (gate G2: "只允许跳过
// 作废清单上的用例"). Against the Go build of this tree they still run.
//
// Each listed test calls skipObsoleteUnderTS(t) as its first statement;
// TestObsoleteRegistryIsTheDisposeList pins both the list and the calls.

import (
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// obsoleteUnderTS names each retired test with its reason.
var obsoleteUnderTS = map[string]string{
	// w174: the `pf daemon ensure` tmux supervision loop. dev.29 has no
	// daemon process and no `pf daemon`: the workstation launcher runs the
	// station (owner 12-03; cut-list §1.5 "daemon/supervise/components/migrate 删";
	// allowed difference A1/A3).
	"TestW174EnsureIdempotentCanonicalArgv":                "`pf daemon ensure` and its tmux loop are gone: the launcher runs the station (cut-list §1.5; allowed diff A3)",
	"TestW174DaemonHonoursDaemonTable":                     "`pf daemon ensure`'s canonical argv and `pf ops shutdown` are gone (cut-list §1.5, BRIEF R2; allowed diffs A3, C5-1)",
	"TestW174EnsureConcurrentStartsOneLoopOneDaemon":       "the ensure.lock / one-loop race belongs to `pf daemon ensure`, which is gone (plan-test §2.2: ensure/进程树不要)",
	"TestW174LoopRestartsKilledDaemon":                     "the tmux loop that revives a killed daemon is gone: the launcher supervises the station (cut-list §1.5)",
	"TestW174GracefulStopEndsTheLoop":                      "the tmux loop and `pf ops shutdown` are gone (cut-list §1.5, BRIEF R2; allowed diff C5-1)",
	"TestW174KilledLoopLeavesDaemonForGracefulStop":        "install.sh's leftover-loop fallback and `pf ops shutdown` are gone (no bare metal; BRIEF R2)",
	"TestW174EnsureStartsWithEveryCellUnbound":             "`pf daemon ensure` is gone; an unbound Cell's start is the station's own (W348 no-workspace Cell) (cut-list §1.5)",
	"TestW174EnsureWithoutTmuxStartsOneUnsupervisedDaemon": "`pf daemon ensure` without tmux is gone with the command (cut-list §1.5; allowed diff A3)",
	// w113 Install*: install.sh on bare metal. dev.29 ships only the
	// Bundle (owner 12-03: pf 只在主机内运行，不支持裸机).
	"TestW113InstallOldShapeUntouched": "install.sh is retired: dev.29 installs only as a Bundle on a host (owner 12-03, no bare metal)",
	"TestW113InstallFreshTemplate":     "install.sh is retired: the launcher writes the host config (owner 12-03, no bare metal)",
	"TestW113InstallDaemonFlagSurface": "install.sh's `pf daemon` launch is retired: the launcher starts the station (owner 12-03, no bare metal)",
	// v2: the bare-metal step-command links install.sh lays down.
	"TestV2StepCommandsInstallLinks": "the bare-metal install of step-command links is retired with install.sh (owner 12-03, no bare metal)",
}

// skipObsoleteUnderTS skips t with its registered reason when the run tests
// the TS pf or the TS station.
func skipObsoleteUnderTS(t *testing.T) {
	t.Helper()
	reason, ok := obsoleteUnderTS[t.Name()]
	if !ok {
		t.Fatalf("skipObsoleteUnderTS: %s is not on the obsolete list (obsolete_test.go)", t.Name())
	}
	if tsUnderTest() {
		t.Skip("obsolete under the TS rewrite (plan-test §1.1): " + reason)
	}
}

// tsUnderTest reports whether this run tests a TS implementation: the TS
// station (ENGINE_UNDER_TEST=ts) or the TS pf (PF_UNDER_TEST naming a
// script or a node entry rather than a native binary).
func tsUnderTest() bool {
	return underTest.kind() == engineTS || pfUnderTestKind() == engineTS
}

// pfUnderTestKind answers engineTS when PF_UNDER_TEST names something that
// is not an ELF binary (the TS pf is one bundled node script), else engineGo.
func pfUnderTestKind() string {
	v := os.Getenv("PF_UNDER_TEST")
	if v == "" {
		return engineGo
	}
	f, err := os.Open(v)
	if err != nil {
		return engineGo
	}
	defer f.Close()
	head := make([]byte, 4)
	if n, _ := io.ReadFull(f, head); n == 4 && string(head) == "\x7fELF" {
		return engineGo
	}
	return engineTS
}

// TestObsoleteRegistryIsTheDisposeList pins the registry to plan-test
// §1.1's twelve (w174_daemon_ensure ×8, w113 Install* ×3,
// TestV2StepCommandsInstallLinks), each a test of this package whose first
// statement is skipObsoleteUnderTS(t), and no other test calling it.
func TestObsoleteRegistryIsTheDisposeList(t *testing.T) {
	if len(obsoleteUnderTS) != 12 {
		t.Fatalf("the obsolete list has %d entries, plan-test §1.1 retires 12", len(obsoleteUnderTS))
	}
	files, err := filepath.Glob("*_test.go")
	if err != nil {
		t.Fatal(err)
	}
	head := regexp.MustCompile(`(?m)^func (Test\w+)\(t \*testing\.T\) \{\n\s*(.*)\n`)
	callers := map[string]bool{}
	declared := map[string]bool{}
	for _, f := range files {
		raw, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range head.FindAllStringSubmatch(string(raw), -1) {
			declared[m[1]] = true
			if strings.TrimSpace(m[2]) == "skipObsoleteUnderTS(t)" {
				callers[m[1]] = true
			}
		}
	}
	var bad []string
	for name := range obsoleteUnderTS {
		if !declared[name] {
			bad = append(bad, name+": no such test")
		} else if !callers[name] {
			bad = append(bad, name+": does not start with skipObsoleteUnderTS(t)")
		}
	}
	for name := range callers {
		if _, ok := obsoleteUnderTS[name]; !ok {
			bad = append(bad, name+": calls skipObsoleteUnderTS but is not on the list")
		}
	}
	sort.Strings(bad)
	if len(bad) > 0 {
		t.Fatalf("the obsolete registry and the tests disagree:\n  %s", strings.Join(bad, "\n  "))
	}
}
