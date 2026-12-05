package workflow_test

// d31_access_key_test.go: the lane key `access` (polyforge#286 dev.31
// AUTH-STEP-KEY; auth-model §4.1) — a step's and `defaults`' optional map of
// files, network and deny. autonomy/confirm/enforce (a session's keys), an
// unknown key and a bad value are WFC-112; each step's access is composed
// key by key from the nearest layer that declares it (the step's own, else
// defaults.access), deny one layer's list whole. A lane declaring none
// loads as before (Access nil). The TS loader answers the same, byte for
// byte (conformance/golden/workflows/load-cases.json, the access cases).

import (
	"reflect"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/workflow"
	"github.com/silgrid/polyforge/internal/common/workflow/workflowtest"
)

func TestD31AccessKeyComposes(t *testing.T) {
	front := "defaults:\n  access: {network: open, deny: [install]}\nsteps:\n" +
		"  - id: a\n" +
		"  - id: b\n    access: {deny: [\"cmd:  docker \\t push   *  \"]}\n" +
		"  - id: c\n    access: {deny: []}\n" +
		"  - id: d\n    access: {network: off, files: read-only}\n"
	lane, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", front))
	if len(errs) > 0 {
		t.Fatalf("defects %v, want none", errs)
	}
	if want := (&workflow.StepAccess{Network: "open", Deny: []string{"install"}}); !reflect.DeepEqual(lane.Defaults.Access, want) {
		t.Errorf("defaults access = %+v, want %+v", lane.Defaults.Access, want)
	}
	want := map[string]*workflow.StepAccess{
		"a": {Network: "open", Deny: []string{"install"}},
		"b": {Network: "open", Deny: []string{"cmd:docker push *"}},
		"c": {Network: "open", Deny: []string{}},
		"d": {Files: "read-only", Network: "off", Deny: []string{"install"}},
	}
	for _, s := range lane.Steps {
		if !reflect.DeepEqual(s.Access, want[s.ID]) {
			t.Errorf("step %s access = %+v, want %+v", s.ID, s.Access, want[s.ID])
		}
	}

	plain, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", "steps:\n  - id: x\n    access: {}\n  - id: y\n"))
	if len(errs) > 0 {
		t.Fatalf("defects %v, want none", errs)
	}
	for _, s := range plain.Steps {
		if s.Access != nil {
			t.Errorf("step %s access = %+v, want none (no layer declares a key)", s.ID, s.Access)
		}
	}
}

func TestD31AccessKeyRefusals(t *testing.T) {
	for _, c := range []struct{ access, path, msg string }{
		{"{autonomy: ask}", "steps[0](x).access.autonomy", "autonomy is a session's key, not a step's: a step runs unattended and asks nobody before it acts — delete it (to keep a step from an action, list the action in deny)"},
		{"{confirm: [push]}", "steps[0](x).access.confirm", "confirm is a session's key, not a step's: a step runs unattended and nobody answers a confirmation — move its actions to deny, or delete it"},
		{"{enforce: hard}", "steps[0](x).access.enforce", "enforce is a session's key, not a step's: a step has no hard isolation (the isolated worker runs no shell, and a step needs one) — delete it; files and network hold a step's file and web tools only"},
		{"{paths: [repos]}", "steps[0](x).access.paths", `"paths" is not an access key (a step's access takes files, network and deny)`},
		{"[files]", "steps[0](x).access", "want a mapping of files, network and deny"},
		{"{files: everywhere}", "steps[0](x).access.files", `"everywhere" is not a files scope (want any, workspace or read-only)`},
		{"{network: closed}", "steps[0](x).access.network", `"closed" is not a network value (want open or off)`},
		{"{deny: [rm]}", "steps[0](x).access.deny[0]", `"rm" is not an action (want push, destructive, install or cmd:<glob>)`},
		{"{deny: [\"cmd:\"]}", "steps[0](x).access.deny[0]", `"cmd:" names no command (cmd:<glob>, e.g. cmd:docker push *)`},
		{"{deny: [\"cmd:a\\u0001b\"]}", "steps[0](x).access.deny[0]", `"cmd:a\x01b": a cmd: glob holds no control character`},
		{"{deny: [\"cmd:git push\", \"cmd:git  push\"]}", "steps[0](x).access.deny[1]", `action "cmd:git push" is listed twice`},
	} {
		front := "steps:\n  - id: x\n    access: " + c.access + "\n"
		_, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", front))
		if len(errs) != 1 || errs[0].Code != workflow.CodeInvalidValue || errs[0].Path != c.path || errs[0].Msg != c.msg {
			t.Errorf("%s: defects %v, want one %s at %s: %s", c.access, errs, workflow.CodeInvalidValue, c.path, c.msg)
		}
	}
	_, errs := workflow.Load(workflowtest.WriteLaneUnchecked(t, t.TempDir(), "demo", "defaults:\n  access: {enforce: soft}\nsteps:\n  - id: x\n"))
	if len(errs) != 1 || errs[0].Path != "defaults.access.enforce" || errs[0].Code != workflow.CodeInvalidValue {
		t.Errorf("defaults.access.enforce: defects %v, want one %s there", errs, workflow.CodeInvalidValue)
	}
}

func TestD31AccessKeyInTheRegistry(t *testing.T) {
	dump := workflow.RegistryDump()
	for _, want := range []string{"\n[access keys]\ndeny: ", "\naccess.files: read-only\n", "\naccess.network: open\n", "\naccess.deny: destructive\n"} {
		if !strings.Contains(dump, want) {
			t.Errorf("the registry dump lacks %q", want)
		}
	}
	for _, set := range []string{"[step keys]", "[defaults keys]"} {
		section, _, _ := strings.Cut(dump[strings.Index(dump, set):], "\n\n")
		if !strings.Contains(section, "\naccess: map {files, network, deny}") {
			t.Errorf("%s carries no access key:\n%s", set, section)
		}
	}
}
