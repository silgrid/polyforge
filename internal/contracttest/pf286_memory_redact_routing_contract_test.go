package test

// pf286_memory_redact_routing_contract_test.go: a text contract. MIG-G2
// (polyforge#286 dev.28) shipped `pf memory redact <id>` and taught it in
// verbs/memory.md, but the routing skill's intent table only routed
// "show that memory's full body" there — a session asked to take a memory
// back had no row to find the verb from. This pins the row: the redact
// intent (EN / 中文) routes to `verbs/memory.md` naming `pf memory redact`,
// with the same Chinese triggers the fragment lists, and the show row stays.
//
// Red on the tree before the row: SKILL.md never names the redact intent.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var (
	pf286RedactSkillRel = filepath.Join("skills", "polyforge", "SKILL.md")
	pf286RedactFragRel  = filepath.Join("skills", "polyforge", "verbs", "memory.md")
)

func TestPF286MemoryRedactRoutingContract(t *testing.T) {
	root := v1Root(t)
	skillRaw, err := os.ReadFile(filepath.Join(root, pf286RedactSkillRel))
	if err != nil {
		t.Fatalf("%s is the routing skill the redact intent must be routable from: %v", pf286RedactSkillRel, err)
	}
	fragRaw, err := os.ReadFile(filepath.Join(root, pf286RedactFragRel))
	if err != nil {
		t.Fatalf("%s owns `pf memory redact`: %v", pf286RedactFragRel, err)
	}
	frag := string(fragRaw)

	// the fragment teaches the verb and lists the triggers the row repeats
	triggers := []string{"删掉那条记忆", "撤销那条记忆"}
	for _, tok := range append([]string{"pf memory redact <id>", "## Redact"}, triggers...) {
		if !strings.Contains(frag, tok) {
			t.Fatalf("%s must carry %q — the row below points at it", pf286RedactFragRel, tok)
		}
	}

	// one intent-table row routes the redact intent to the fragment
	var redactRow, showRow string
	for _, line := range strings.Split(string(skillRaw), "\n") {
		if !strings.HasPrefix(line, "| ") {
			continue
		}
		if strings.Contains(line, "撤销那条记忆") {
			if redactRow != "" {
				t.Fatalf("%s carries two rows for the redact intent:\n%s\n%s", pf286RedactSkillRel, redactRow, line)
			}
			redactRow = line
		}
		if strings.Contains(line, "看看记忆正文") {
			showRow = line
		}
	}
	if redactRow == "" {
		t.Fatalf("%s's intent table has no row for taking a memory back (撤销/删除记忆) — a session never finds `pf memory redact`", pf286RedactSkillRel)
	}
	for _, tok := range append([]string{"delete that memory", "`verbs/memory.md`", "`pf memory redact <id>`", "| AIHub |"}, triggers...) {
		if !strings.Contains(redactRow, tok) {
			t.Errorf("the redact row must carry %q:\n%s", tok, redactRow)
		}
	}
	if showRow == "" || !strings.Contains(showRow, "`verbs/memory.md`") || strings.Contains(showRow, "redact") {
		t.Errorf("the show-the-body row must stay its own row routing to `verbs/memory.md`:\n%s", showRow)
	}
}
