// carries: workflows/_butler/handbook.md, internal/common/workflow/butler_handbook_test.go, apps/workstation/service/README.md, docs/upgrade.d/489.md, docs/concepts.md

package workflow

// The butler's general handbook ships beside the lanes as a factory copy the
// host copies out for the user to edit. The host's mechanical handover and the
// page both read the same fixed headings, so the format is pinned here; the
// text must stay project-neutral because every workspace's butler loads it.

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

const butlerHandbook = "../../../workflows/_butler/handbook.md"

// butlerSections are the handbook's level-2 headings, in order.
var butlerSections = []string{
	"你是谁",
	"只管运行期",
	"每次醒来",
	"你自己能做的",
	"必须交给人的",
	"「待你确认」的写法",
	"交接文档",
	"内置脚本出问题时",
	"硬规矩",
}

// butlerHandoverSections are the handover document's six headings; the host
// writes the same six when it has to compose a handover itself.
var butlerHandoverSections = []string{
	"现状",
	"做过的决定",
	"待你确认",
	"在跑与等待的票",
	"脚本与环境",
	"下一步",
}

// butlerSplit answers the handbook's level-2 sections in order, title
// and body; a heading inside a fenced template belongs to its section.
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

func butlerSection(t *testing.T, bodies map[string]string, title string) string {
	t.Helper()
	body, ok := bodies[title]
	if !ok {
		t.Fatalf("%s carries no %q section", butlerHandbook, title)
	}
	return body
}

// firstFence answers the content of the first fenced block in s.
func firstFence(t *testing.T, s, where string) string {
	t.Helper()
	open := strings.Index(s, "\n```")
	if open < 0 {
		t.Fatalf("%s: the %s section carries no fenced template", butlerHandbook, where)
	}
	rest := s[open+4:]
	rest = rest[strings.Index(rest, "\n")+1:]
	end := strings.Index(rest, "\n```")
	if end < 0 {
		t.Fatalf("%s: the %s template's fence is not closed", butlerHandbook, where)
	}
	return rest[:end+1]
}

func mustMention(t *testing.T, body, where string, words ...string) {
	t.Helper()
	for _, w := range words {
		if !strings.Contains(body, w) {
			t.Errorf("%s: the %s section does not mention %q", butlerHandbook, where, w)
		}
	}
}

func TestButlerHandbookFormat(t *testing.T) {
	raw, err := os.ReadFile(butlerHandbook)
	if err != nil {
		t.Fatalf("the release ships the butler handbook beside the lanes: %v", err)
	}
	front, body, ok := SplitFrontmatter(raw)
	if !ok || !strings.Contains(string(front), "name: butler-handbook") || !strings.Contains(string(front), "description: ") || strings.TrimSpace(string(body)) == "" {
		t.Fatalf("%s needs a frontmatter (name: butler-handbook, a description) and a body", butlerHandbook)
	}
	doc := "\n" + string(body)

	own, bodies := butlerSplit(doc)
	if strings.Join(own, "|") != strings.Join(butlerSections, "|") {
		t.Errorf("%s sections = %q, want %q in this order", butlerHandbook, own, butlerSections)
	}

	mustMention(t, butlerSection(t, bodies, "你自己能做的"), "你自己能做的",
		"领", "二分", "退回", "修红", "已定范围", "重试一次", "额度")
	mustMention(t, butlerSection(t, bodies, "必须交给人的"), "必须交给人的",
		"产品行为", "削弱", "发版", "部署", "凭据", "权限", "裁定", "已定范围", "立项", "车道", "AIHub 版本")
	mustMention(t, butlerSection(t, bodies, "硬规矩"), "硬规矩",
		"凭据", "强推", "历史")

	ask := firstFence(t, butlerSection(t, bodies, "「待你确认」的写法"), "「待你确认」的写法")
	mustMention(t, ask, "「待你确认」模板", "待你确认", "背景", "建议", "选项")

	var handover []string
	for _, ln := range strings.Split(firstFence(t, butlerSection(t, bodies, "交接文档"), "交接文档"), "\n") {
		if strings.HasPrefix(ln, "## ") {
			handover = append(handover, strings.TrimPrefix(ln, "## "))
		}
	}
	if strings.Join(handover, "|") != strings.Join(butlerHandoverSections, "|") {
		t.Errorf("%s handover template headings = %q, want %q", butlerHandbook, handover, butlerHandoverSections)
	}

	// every workspace's butler loads this text: no product component, no
	// built-in lane, no ticket reference and no dated ruling
	lower := strings.ToLower(doc)
	for _, w := range []string{"polyforge", "aihub", "pi-web", "pi web", "webui", "pf-core", "pf-cli", "pf-station", "pf-engine", "workstation", "develop", "integrate", "rehearse", "micro", "epic"} {
		if strings.Contains(lower, w) {
			t.Errorf("%s names %q: the handbook is project-neutral", butlerHandbook, w)
		}
	}
	for _, re := range []*regexp.Regexp{regexp.MustCompile(`#[0-9]+`), regexp.MustCompile(`20[0-9]{2}-[0-9]{2}`), regexp.MustCompile(`[0-9]+月[0-9]+日`)} {
		if m := re.FindString(doc); m != "" {
			t.Errorf("%s carries %q: no ticket references or dates in the handbook", butlerHandbook, m)
		}
	}

	// a command the handbook tells the butler to run is a real pf verb
	verbs := pfVerbs(t)
	for _, m := range regexp.MustCompile("`pf ([a-z][a-z-]*)").FindAllStringSubmatch(doc, -1) {
		if !verbs[m[1]] {
			t.Errorf("%s runs `pf %s`, which the pf verb index does not list", butlerHandbook, m[1])
		}
	}

	dirs, err := LaneDirs("../../../workflows")
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range dirs {
		if strings.HasSuffix(d, "_butler") {
			t.Fatalf("the butler's directory is no lane, yet the lane set lists %s", d)
		}
	}
}

// pfVerbs answers the verbs of the generated verb index in the command
// reference.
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
