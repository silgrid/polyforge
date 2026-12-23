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

// butlerHandbooks are the shipped butler handbooks and their level-2 headings, in order.
var butlerHandbooks = []handbookSpec{
	{file: "common.md", name: "butler-common", sections: []string{
		"必须交给人的", "查资料只取需要的部分", "「待你确认」的写法", "交接文档", "工具出问题时", "硬规矩",
	}},
	{file: "project.md", name: "butler-project", sections: []string{
		"你是谁", "只管运行期",
	}},
	{file: "ticket.md", name: "butler-ticket", sections: []string{
		"每次醒来", "你自己能做的", "收尾",
	}},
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

func butlerSection(t *testing.T, file string, bodies map[string]string, title string) string {
	t.Helper()
	body, ok := bodies[title]
	if !ok {
		t.Fatalf("%s carries no %q section", file, title)
	}
	return body
}

// firstFence answers the content of the first fenced block in s.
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

func mustMention(t *testing.T, file, body, where string, words ...string) {
	t.Helper()
	for _, w := range words {
		if !strings.Contains(body, w) {
			t.Errorf("%s: the %s section does not mention %q", file, where, w)
		}
	}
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

		// every workspace's butler loads this text: no product component, no
		// built-in lane, no ticket reference and no dated ruling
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
		// a command the handbook tells the butler to run is a real pf verb
		for _, m := range regexp.MustCompile("`pf ([a-z][a-z-]*)").FindAllStringSubmatch(doc, -1) {
			if !verbs[m[1]] {
				t.Errorf("%s runs `pf %s`, which the pf verb index does not list", path, m[1])
			}
		}

		switch path {
		case "common.md":
			mustMention(t, path, butlerSection(t, path, bodies, "必须交给人的"), "必须交给人的",
				"产品行为", "削弱", "发版", "部署", "凭据", "权限", "裁定", "已定范围", "立项", "车道")
			mustMention(t, path, butlerSection(t, path, bodies, "工具出问题时"), "工具出问题时",
				"工具调用失败", "恢复后先核对台账", "不能把通知中断当成步骤失败")
			mustMention(t, path, butlerSection(t, path, bodies, "硬规矩"), "硬规矩",
				"凭据", "强推", "历史")
			ask := firstFence(t, path, butlerSection(t, path, bodies, "「待你确认」的写法"), "「待你确认」的写法")
			mustMention(t, path, ask, "「待你确认」模板", "待你确认", "背景", "建议", "选项")
			var handover []string
			for _, ln := range strings.Split(firstFence(t, path, butlerSection(t, path, bodies, "交接文档"), "交接文档"), "\n") {
				if strings.HasPrefix(ln, "## ") {
					handover = append(handover, strings.TrimPrefix(ln, "## "))
				}
			}
			if strings.Join(handover, "|") != strings.Join(butlerHandoverSections, "|") {
				t.Errorf("%s handover template headings = %q, want %q", path, handover, butlerHandoverSections)
			}
		case "project.md":
			mustMention(t, path, butlerSection(t, path, bodies, "只管运行期"), "只管运行期",
				"pf file followup list --project <项目> --state unclaimed",
				"followup_cleanup=yes",
				"满 10 条",
				"不替用户确认",
				"用户取消了就不再为这些条目建票")
		case "ticket.md":
			mustMention(t, path, butlerSection(t, path, bodies, "你自己能做的"), "你自己能做的",
				"领", "退回", "已定范围", "重试一次", "额度",
				"step.handed_off", "交接正文", "步骤产物", "逐项核对 owes、证据号、退出码", "缺项或过期不能当作通过",
				"每次决定都用 decide", "引用相关证据号", "--per-owner", "按台账序号写工单评论", "断线自动补写", "不要再发一份",
				"member.failed", "转正", "--resume")
			mustMention(t, path, butlerSection(t, path, bodies, "每次醒来"), "每次醒来",
				"LANE.md 全文", "按当前车道正文", "不重复之前的决定")
			mustMention(t, path, butlerSection(t, path, bodies, "收尾"), "收尾",
				"pf file followup list --project <项目> --state unclaimed",
				"pf queue --project <项目> --attr followup_cleanup=yes --limit 1",
				"最近一张清理票",
				"满 10 条",
				"收进来的条目",
				"claims_followups",
				"attrs",
				"followup_cleanup",
				"不带 `bundle_name`",
				"不加 `--suggest-lane`",
				"未核实",
				"不逐条读代码核实",
				"不分单元",
				"不写验收",
				"重查一次台账并再试一次",
				"不替用户确认",
				"用户取消了就不再为这些条目建票")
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
