package handbook

import (
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
)

const handbookDir = "../../../workflows/_butler"

type handbookSpec struct {
	file     string
	name     string
	sections []string
}

var butlerHandbooks = []handbookSpec{
	{file: "common.md", name: "butler-common", sections: []string{
		"必须交给人的", "查资料只取需要的部分", "「待你确认」的写法", "交接文档", "工具出问题时", "硬规矩",
	}},
	{file: "ticket.md", name: "butler-ticket", sections: []string{
		"每次醒来", "你自己能做的", "收尾",
	}},
	{file: "run.md", name: "butler-run", sections: []string{
		"每次醒来", "你能做的", "拿不准就问", "硬规矩",
	}},
}

var butlerHandoverSections = []string{
	"现状",
	"做过的决定",
	"待你确认",
	"在跑与等待的票",
	"脚本与环境",
	"下一步",
}

func butlerSplit(doc string) (titles []string, bodies map[string]string) {
	bodies = map[string]string{}
	fenced, cur := false, ""
	for _, ln := range strings.Split(doc, "\n") {
		if strings.HasPrefix(ln, "```") {
			fenced = !fenced
		}
		if !fenced && strings.HasPrefix(ln, "## ") {
			cur = strings.TrimPrefix(ln, "## ")
			titles = append(titles, cur)
			continue
		}
		if cur != "" {
			bodies[cur] += "\n" + ln
		}
	}
	return titles, bodies
}

func butlerSection(t *testing.T, file string, bodies map[string]string, title string) string {
	t.Helper()
	body, ok := bodies[title]
	if !ok {
		t.Fatalf("%s carries no %q section", file, title)
	}
	return body
}

func firstFence(t *testing.T, file, s, where string) string {
	t.Helper()
	open := strings.Index(s, "\n```")
	if open < 0 {
		t.Fatalf("%s: the %s section carries no fenced template", file, where)
	}
	rest := s[open+4:]
	rest = rest[strings.Index(rest, "\n")+1:]
	end := strings.Index(rest, "\n```")
	if end < 0 {
		t.Fatalf("%s: the %s template's fence is not closed", file, where)
	}
	return rest[:end+1]
}

func TestButlerHandbookFormat(t *testing.T) {
	verbs := pfVerbs(t)
	seen := map[string]bool{}
	for _, spec := range butlerHandbooks {
		path := spec.file
		raw, err := os.ReadFile(filepath.Join(handbookDir, path))
		if err != nil {
			t.Fatalf("the release ships the butler handbook %s beside the lanes: %v", path, err)
		}
		seen[path] = true
		text, opened := strings.CutPrefix(string(raw), "---\n")
		front, body, closed := strings.Cut(text, "\n---\n")
		if !opened || !closed || !strings.Contains(front, "name: "+spec.name) || !strings.Contains(front, "description: ") || strings.TrimSpace(body) == "" {
			t.Fatalf("%s needs a frontmatter (name: %s, a description) and a body", path, spec.name)
		}
		doc := "\n" + body
		own, bodies := butlerSplit(doc)
		if !slices.Equal(own, spec.sections) {
			t.Errorf("%s sections = %q, want %q in this order", path, own, spec.sections)
		}

		lower := strings.ToLower(doc)
		for _, w := range []string{"polyforge", "aihub", "pi-web", "pi web", "webui", "pf-core", "pf-cli", "pf-station", "pf-engine", "workstation", "develop", "integrate", "epic"} {
			if strings.Contains(lower, w) {
				t.Errorf("%s names %q: the handbook is project-neutral", path, w)
			}
		}
		for _, re := range []*regexp.Regexp{regexp.MustCompile(`#[0-9]+`), regexp.MustCompile(`20[0-9]{2}-[0-9]{2}`), regexp.MustCompile(`[0-9]+月[0-9]+日`)} {
			if m := re.FindString(doc); m != "" {
				t.Errorf("%s carries %q: no ticket references or dates in the handbook", path, m)
			}
		}
		for _, w := range []string{"二分", "修红", "内置脚本", "watch.mjs", "pending.mjs", "_shared/scripts/", "pfstep/"} {
			if strings.Contains(doc, w) {
				t.Errorf("%s contains a lane-specific rule or retired script: %q", path, w)
			}
		}
		for _, m := range regexp.MustCompile("`pf ([a-z][a-z-]*)").FindAllStringSubmatch(doc, -1) {
			if !verbs[m[1]] {
				t.Errorf("%s runs `pf %s`, which the pf verb index does not list", path, m[1])
			}
		}

		if path == "common.md" {
			var handover []string
			for _, ln := range strings.Split(firstFence(t, path, butlerSection(t, path, bodies, "交接文档"), "交接文档"), "\n") {
				if strings.HasPrefix(ln, "## ") {
					handover = append(handover, strings.TrimPrefix(ln, "## "))
				}
			}
			if strings.Join(handover, "|") != strings.Join(butlerHandoverSections, "|") {
				t.Errorf("%s handover template headings = %q, want %q", path, handover, butlerHandoverSections)
			}
		}
	}
	entries, err := os.ReadDir(handbookDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name() == "LANE.md" {
			t.Fatal("the handbook directory must not define a lane")
		}
		if strings.HasSuffix(entry.Name(), ".md") && !seen[entry.Name()] && entry.Name() != "handbook.md" {
			t.Errorf("unexpected handbook file %s", entry.Name())
		}
	}
	if _, err := os.Stat(filepath.Join(handbookDir, "handbook.md")); !os.IsNotExist(err) {
		t.Fatal("the old single handbook must not be shipped beside the three parts")
	}
}

var (
	formalStalledClause = regexp.MustCompile(`正式步骤：[^\n]*(?:还在跑|仍在跑)[^\n]*主机不会直接停掉[^\n]*先用\s*` + "`pf run show[^`]*`" + `[^\n]*核实[^\n]*再决定是否\s*` + "`pf run stop")
	wokenStalledClause  = regexp.MustCompile(`被叫醒成员：[^\n]*主机已(?:经)?(?:把它)?关掉[^\n]*` + "`member\\.failed`" + `[^\n]*不用再去停它`)
)

func stepStalledBlock(doc string) string {
	lines := strings.Split(doc, "\n")
	for i, ln := range lines {
		if strings.HasPrefix(ln, "- ") && strings.Contains(ln, "`step.stalled`") {
			end := i + 1
			for end < len(lines) && strings.HasPrefix(lines[end], "  ") {
				end++
			}
			return strings.Join(lines[i:end], "\n")
		}
	}
	return ""
}

func checkStepStalled(doc string) []string {
	block := stepStalledBlock(doc)
	if block == "" {
		return []string{"missing `step.stalled` bullet block"}
	}
	var problems []string
	if !formalStalledClause.MatchString(block) {
		problems = append(problems, "formal-step clause must state the step is still running, host does not stop it, check with `pf run show` first, then decide whether to `pf run stop`")
	}
	if !wokenStalledClause.MatchString(block) {
		problems = append(problems, "woken-member clause must state the host already closed it, reports `member.failed`, and no stop is needed")
	}
	return problems
}

func TestButlerHandbookStepStalled(t *testing.T) {
	for _, file := range []string{"ticket.md", "run.md"} {
		raw, err := os.ReadFile(filepath.Join(handbookDir, file))
		if err != nil {
			t.Fatalf("read %s: %v", file, err)
		}
		for _, problem := range checkStepStalled(string(raw)) {
			t.Errorf("%s: %s", file, problem)
		}
	}
	reversed := strings.Join([]string{
		"- 收到 `step.stalled` 分两种情形：",
		"  - 正式步骤：不用核实 `pf run show`，直接 `pf run stop` 停掉。",
		"  - 没轮到的被叫醒成员：主机不会把它关掉，不报 `member.failed`，需要手动停掉。",
	}, "\n")
	if got := checkStepStalled(reversed); len(got) != 2 {
		t.Errorf("reversed step.stalled instructions must fail both checks, got %d failures: %v", len(got), got)
	}
}

func pfVerbs(t *testing.T) map[string]bool {
	t.Helper()
	raw, err := os.ReadFile("../../../docs/reference/commands.md")
	if err != nil {
		t.Fatal(err)
	}
	doc := string(raw)
	start := strings.Index(doc, "<!-- generated by tools/doclists: verbs")
	end := strings.Index(doc, "<!-- end generated -->")
	if start < 0 || end < start {
		t.Fatal("the command reference carries no generated verb index")
	}
	verbs := map[string]bool{}
	for _, m := range regexp.MustCompile("`([a-z][a-z-]*)`").FindAllStringSubmatch(doc[start:end], -1) {
		verbs[m[1]] = true
	}
	if len(verbs) < 10 {
		t.Fatalf("the verb index lists only %d verbs", len(verbs))
	}
	return verbs
}
