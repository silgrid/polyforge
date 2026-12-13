// carries: skills/polyforge/SKILL.md, skills/polyforge/verbs/*.md, skills/output-format/SKILL.md, skills/lane-authoring/SKILL.md
//
// polyforge#286 dev.29 H2: the routing skill teaches only the TS pf's
// surface. The TS rewrite deletes verbs and flags (cut-list D1–D10, O1–O6,
// owner 12-03; O-a, owner 12-04): `pf daemon` (ensure included),
// `pf supervise`, `pf components`, `pf migrate`, `pf cell`, `pf profile`,
// `config migrate/reload/workspace`, `ops role/shutdown/models/unclassified`,
// `task spawn`, `watch decisions/dismiss/--demand`, `msg analyze/prompt` and
// the doctor's retired rows' flags. `pf cell list` stays read-only (#286
// release), but the skill names no `pf cell` at all: Cells are the host
// page's. The station is kept up by the
// host's service manager, so no session adapter starts anything. This guard
// fails on any skill text that still teaches a deleted verb, sub-action or
// flag, on any skill file the cut removed, and on a routing table that lost
// the replacement paths (the pending view = `ops status` + `watch --once`,
// errands = the session's own sub-agents, Cells and keys = the host page).

package test

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// pf286TSVerbs is the TS pf's verb table (apps/pf/src/kernel/command.ts
// `commands`) plus the kernel's own `help`.
var pf286TSVerbs = map[string]bool{
	"file": true, "queue": true, "cancel": true, "recall": true, "remember": true, "memory": true,
	"submit": true, "answer": true, "pause": true, "resume": true, "wrap": true, "override": true,
	"params": true, "ops": true, "watch": true, "task": true, "step": true, "msg": true,
	"whoami": true, "users": true, "api-keys": true, "machines": true, "projects": true, "backup": true,
	"doctor": true, "version": true, "init": true, "config": true, "workflows": true, "aihub": true,
	"cell": true, "help": true, "run": true,
	// dev.31 FLEET: the read-only fleet view
	"fleet":    true,
	"feedback": true,
}

// pf286TSActions are the sub-actions of the verbs the cut trimmed, as the TS
// verbs accept them: ops (C5-1, R3 keeps max), task (C5-2), msg (C3-4),
// config (A-C4-5), cell (A-C4-6: the read-only list only); fleet (dev.31 FLEET:
// live and alerts — usage, dispatches and the operations are v0.4's).
var pf286TSActions = map[string]map[string]bool{
	"run": {
		"start": true, "step": true, "show": true, "evidence": true, "check": true, "decide": true,
		"sync": true, "publish": true, "merge": true, "wrap": true, "stop": true,
		"landings": true, "known-red": true, "release-object": true,
	},
	"ops":      {"status": true, "pull": true, "max": true, "drain": true, "end-session": true, "envs": true},
	"task":     {"list": true, "show": true, "cancel": true, "analysis-write": true, "queue": true},
	"msg":      {"send": true, "list": true, "members": true, "group": true, "ack": true, "show": true, "contacts": true},
	"config":   {"get": true, "set": true, "unset": true, "list": true, "validate": true},
	"cell":     {"list": true},
	"fleet":    {"live": true, "alerts": true},
	"feedback": {"preview": true, "issue": true},
}

// pf286Retired are phrases no skill file may carry: a deleted verb, sub-action,
// flag or the deleted decision feed, whether or not it sits in a code span.
var pf286Retired = []string{
	"daemon ensure", "pf supervise", "pf daemon", "pf components", "pf migrate", "migrate cell-layout",
	"pf cell", "pf profile", "config migrate", "config reload", "config workspace",
	"ops role", "ops shutdown", "ops models", "ops unclassified", "task spawn",
	"watch decisions", "watch dismiss", "--demand", "msg analyze", "msg prompt",
	"--prune-chat-state", "--fix-harness-prompts", "--fix-install-layout", "doctor --harness",
	"--expect-state", "decision feed", "ops schedules",
}

// pf286Removed are the skill files the cut deletes (cut-list §1.5; O-a).
var pf286Removed = []string{
	"skills/polyforge/verbs/cell.md",
	"skills/polyforge/verbs/migrate.md",
	"skills/polyforge/verbs/supervise.md",
	"skills/polyforge/verbs/components.md",
	// the bare-metal session adapters (tools/install.sh registered them): their
	// whole job was `pf daemon ensure` + `pf ops role`, both deleted; the
	// host's service manager keeps the station running and the station links
	// the skill with no hook and no extension
	"skills/polyforge/hooks/claude-session-start.sh",
	"skills/polyforge/extensions/pf-chat.ts",
}

// pf286SkillFiles answers every file under skills/, by its slash path.
func pf286SkillFiles(t *testing.T) []string {
	t.Helper()
	root := v1Root(t)
	var out []string
	err := filepath.WalkDir(filepath.Join(root, "skills"), func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			rel, _ := filepath.Rel(root, p)
			out = append(out, filepath.ToSlash(rel))
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(out)
	return out
}

func TestPF286SkillTeachesNoRetiredVerb(t *testing.T) {
	for _, rel := range pf286SkillFiles(t) {
		flat := w68Flat(t, rel)
		lower := strings.ToLower(flat)
		for _, bad := range pf286Retired {
			if strings.Contains(lower, strings.ToLower(bad)) {
				t.Errorf("%s still teaches %q, which the TS pf deleted", rel, bad)
			}
		}
	}
	for _, rel := range pf286Removed {
		if _, err := os.Stat(filepath.Join(v1Root(t), filepath.FromSlash(rel))); err == nil {
			t.Errorf("%s still exists: the cut deleted what it teaches", rel)
		}
	}
}

// pf286CodeSpan matches a fenced block or an inline code span.
var pf286CodeSpan = regexp.MustCompile("(?s)```.*?```|`[^`\n]+`")

// pf286Invocation matches one `pf …` command inside a code span: the global
// flags before the verb (a value flag with its value), the verb, and the
// word after it.
var pf286Invocation = regexp.MustCompile(`(?:^|[\s;&|(` + "`" + `])pf((?:\s+--(?:json|version)|\s+--(?:config|socket|user|profile)(?:=|\s+)\S+)*)\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?`)

func TestPF286SkillCommandsAreTSVerbs(t *testing.T) {
	for _, rel := range pf286SkillFiles(t) {
		if !strings.HasSuffix(rel, ".md") {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(v1Root(t), filepath.FromSlash(rel)))
		if err != nil {
			t.Fatal(err)
		}
		body := string(raw)
		for _, at := range pf286CodeSpan.FindAllStringIndex(body, -1) {
			span := body[at[0]:at[1]]
			// "There is no `pf ship` verb": a span the prose negates names
			// an absent verb on purpose.
			if strings.HasSuffix(body[:at[0]], "no ") {
				continue
			}
			for _, m := range pf286Invocation.FindAllStringSubmatch(span, -1) {
				verb, action := m[2], m[3]
				if !pf286TSVerbs[verb] {
					t.Errorf("%s: %q runs `pf %s`, which is no TS pf verb", rel, strings.TrimSpace(m[0]), verb)
					continue
				}
				if acts, ok := pf286TSActions[verb]; ok && action != "" && !acts[action] {
					t.Errorf("%s: %q runs `pf %s %s`, which the TS pf does not accept", rel, strings.TrimSpace(m[0]), verb, action)
				}
			}
		}
	}
}

func TestPF286SkillRoutesTheReplacementPaths(t *testing.T) {
	skill := w68Flat(t, "skills/polyforge/SKILL.md")
	for _, want := range []string{
		// the pending view (D1): no feed, a status read then a snapshot per work item
		"| what needs me / anything waiting on me / 有什么要我处理的 / 有哪些在等我 | `verbs/watch.md` (`pf ops status`, then `pf watch <wi> --once` for each work item it shows waiting) |",
		// errands (D10, O4): the session's own sub-agent, never a pf task
		"a read-only errand runs in the session's own sub-agent",
		// Cells and keys (O1, O-a): the host page, never the CLI or the agent
		"Cells and their API keys are managed on the host page",
		// the station's keeper (no session adapter starts anything)
		"the host's service manager keeps the station running",
	} {
		if !strings.Contains(skill, want) {
			t.Errorf("skills/polyforge/SKILL.md lacks %q", want)
		}
	}
	task := w68Flat(t, "skills/polyforge/verbs/task.md")
	if !strings.Contains(task, "a read-only errand runs in the session's own sub-agent") {
		t.Errorf("skills/polyforge/verbs/task.md must route an errand to the session's own sub-agent")
	}
}
