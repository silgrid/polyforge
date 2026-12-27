// carries: skills/polyforge/SKILL.md, skills/polyforge/verbs/*.md, skills/output-format/SKILL.md, skills/lane-authoring/SKILL.md
//
// Every command a skill runs is one the pf of this tree accepts.

package test

import (
	"io/fs"
	"maps"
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
	"ops": true, "watch": true, "task": true, "step": true, "msg": true, "run": true,
	"doctor": true, "version": true, "workflows": true, "aihub": true,
	"help": true, "fleet": true, "feedback": true, "agent": true,
}

var pf286TSActions = map[string]map[string]bool{
	"run": {
		"start": true, "step": true, "show": true, "evidence": true, "check": true, "decide": true,
		"sync": true, "publish": true, "merge": true, "wrap": true, "stop": true,
		"landings": true, "known-red": true, "release-object": true,
	},
	"ops":       {"status": true, "exclusive": true, "end-session": true, "envs": true},
	"task":      {"list": true, "show": true, "cancel": true},
	"msg":       {"send": true, "inbox": true, "list": true, "members": true, "group": true, "ack": true, "show": true, "contacts": true, "reply": true, "status": true, "done": true, "draft": true},
	"workflows": {"list": true, "show": true, "validate": true},
	"step": {
		"run": true, "plan": true, "handoff": true, "recall": true, "memory": true, "remember": true,
		"hub": true, "env": true, "note": true, "followup": true,
	},
	"fleet":    {"live": true, "alerts": true},
	"feedback": {"preview": true, "issue": true},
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

// pf286CodeSpan matches a fenced block or an inline code span.
var pf286CodeSpan = regexp.MustCompile("(?s)```.*?```|`[^`\n]+`")

// pf286Invocation matches one `pf …` command inside a code span: the global
// flags before the verb (a value flag with its value), the verb, and the
// word after it.
var pf286Invocation = regexp.MustCompile(`(?:^|[\s;&|(` + "`" + `])pf((?:\s+--(?:json|version)|\s+--(?:config|socket|user|profile)(?:=|\s+)\S+)*)\s+([a-z][a-z-]*)(?:\s+([a-z][a-z-]*))?`)

func TestSkillVerbListMatchesCommandTable(t *testing.T) {
	verbs, _, _, _ := docDriftSets(t)
	if !maps.Equal(pf286TSVerbs, verbs) {
		t.Errorf("skill verbs %v, command table plus help %v", pf286TSVerbs, verbs)
	}
	for verb := range pf286TSActions {
		if !verbs[verb] {
			t.Errorf("skill actions still listed for missing verb %q", verb)
		}
	}
}

func TestSkillCommandsAreTSVerbs(t *testing.T) {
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

func TestSkillRoutesTheReplacementPaths(t *testing.T) {
	skill := w68Flat(t, "skills/polyforge/SKILL.md")
	for _, want := range []string{
		// the pending view (D1): no feed, a status read then a snapshot per work item
		"| what needs me / anything waiting on me / 有什么要我处理的 / 有哪些在等我 | `verbs/watch.md` (`pf watch --host`, then `pf watch <wi> --once` for each work item it shows waiting) |",
		// errands (D10, O4): the session's own sub-agent, never a pf task
		"a read-only errand runs in the session's own sub-agent",
		// Cells and keys (O1, O-a): the host page, never the CLI or the agent
		"Cells and their API keys are managed on the host page",
		// the station's keeper (no session adapter starts anything)
		"the host's own supervisor (on Linux) or the Mac app keeps the station running",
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
