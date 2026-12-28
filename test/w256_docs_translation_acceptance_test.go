package test

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

var w256Docs = []string{
	"01-workflow-skills.md",
	"06-memory-search.md",
	"08-capsule-base-migration.md",
	"v2-converge.md",
	"wi-kind-contract.md",
	"v0-lessons-ledger.md",
}

// Chinese strings that code, a prompt or a test matches byte for byte, so the English docs keep them verbatim.
var w256Allowlist = []string{
	// The memory prompt's headings, as in skills/polyforge/verbs/remember.md; the full-width colon is part of the
	// literal.
	"做了什么", "关键决定", "遗留", "建议新增条目：",
	// The failure classifier's patterns (packages/session/src/task/classify.ts): the machine's own errors,
	"权限不够", "权限被拒绝", "拒绝访问",
	// allowance and auth,
	"余额不足", "欠费", "额度", "配额", "用尽", "用完", "耗尽", "不足",
	"超出", "超限", "超过", "账户", "停用", "禁用", "冻结", "鉴权失败",
	"认证失败", "无效", "密钥", "令牌", "无权限", "没有权限", "权限不足",
	"模型", "接口", "服务",
	// rate limits.
	"并发", "过高", "过大", "过多", "超限", "超出", "超过", "请求",
	"过于", "太", "频繁", "请求频率", "请求过多", "并发超额", "限流",
	"速率限制", "繁忙", "负载过高",
	// A language name the docs may quote.
	"`中文`",
}

// Full-width punctuation is not a Han rune and stays allowed.
var w256HanRe = regexp.MustCompile(`\p{Han}`)

func w256Root(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("repo root: %v", err)
	}
	return root
}

func w256Read(t *testing.T, rel string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(w256Root(t), rel))
	if err != nil {
		t.Fatalf("polyforge#256: read %s: %v", rel, err)
	}
	return string(raw)
}

// Longest first, so a shorter entry (不足) cannot break a longer one (权限不足) before it is matched.
func w256Strip(body string) string {
	ordered := append([]string(nil), w256Allowlist...)
	sort.Slice(ordered, func(i, j int) bool {
		return len([]rune(ordered[i])) > len([]rune(ordered[j]))
	})
	for _, lit := range ordered {
		body = strings.ReplaceAll(body, lit, "")
	}
	return body
}

func TestTranslationHanBarOutsideAllowlist(t *testing.T) {
	const perDoc = 3 // cap the evidence lines per doc
	var offenders []string
	for _, name := range w256Docs {
		rel := filepath.Join("docs", "design", "polyforge-vnext", name)
		body := w256Read(t, rel)
		found := 0
		for i, line := range strings.Split(body, "\n") {
			if !w256HanRe.MatchString(w256Strip(line)) {
				continue
			}
			offenders = append(offenders, fmt.Sprintf("%s:%d: %s", rel, i+1, strings.TrimSpace(line)))
			if found++; found == perDoc {
				break
			}
		}
	}
	if len(offenders) > 0 {
		t.Fatalf("polyforge#256: the six docs are English in place — after stripping the operative-literal allowlist (Families 1–3) no Han rune may remain in any of them (full-width punctuation is not barred) — but non-allowlisted Han survives (first lines per doc):\n%s", strings.Join(offenders, "\n"))
	}
}

var w256DocLinkRe = regexp.MustCompile(`\]\((docs/[^)\s]+)\)`)

// Every docs link in the README's list, docs/zh.md's own included, is also in docs/zh.md, so a new page cannot
// leave the routing page stale.
func TestTranslationReadmeZhRoutingDriftBar(t *testing.T) {
	var targets []string
	firstLine := ""
	inSection := false
	for _, line := range strings.Split(w256Read(t, "README.md"), "\n") {
		if strings.HasPrefix(line, "##") {
			if inSection {
				break // the next section heading ends the list
			}
			inSection = strings.HasPrefix(line, "## Documentation")
			continue
		}
		if !inSection {
			continue
		}
		// A README line may carry several links.
		for _, m := range w256DocLinkRe.FindAllStringSubmatch(line, -1) {
			if len(targets) == 0 {
				firstLine = strings.TrimSpace(line)
			}
			targets = append(targets, m[1])
		}
	}
	if len(targets) == 0 {
		t.Fatalf("polyforge#256: README.md must carry a Documentation list of docs links — the routing page's source of truth — but the section carries no docs link")
	}
	if targets[0] != "docs/zh.md" {
		t.Fatalf("polyforge#256: README.md's Documentation list must open with the zh.md pointer (`中文导读 (Chinese orientation): docs/zh.md`) — it opens with %q instead:\n%s", targets[0], firstLine)
	}
	if !strings.Contains(firstLine, "中文导读") || !strings.Contains(firstLine, "Chinese orientation") {
		t.Fatalf("polyforge#256: README.md's Documentation list's first line is the Chinese orientation pointer `中文导读 (Chinese orientation): docs/zh.md` — the opening line does not carry the pinned wording:\n%s", firstLine)
	}
	zhRaw, err := os.ReadFile(filepath.Join(w256Root(t), "docs", "zh.md"))
	if err != nil {
		t.Fatalf("polyforge#256: docs/zh.md is the deliverable — the Simplified Chinese routing page — and the repo must carry it: %v", err)
	}
	zh := string(zhRaw)
	if strings.TrimSpace(zh) == "" {
		t.Fatalf("polyforge#256: docs/zh.md is empty: the routing page is a document, not a placeholder")
	}
	var missing []string
	for _, target := range targets {
		if !strings.Contains(zh, target) {
			missing = append(missing, target)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("polyforge#256: every docs link in README's Documentation list must also appear in docs/zh.md (the routing page ties README entry for entry; docs/zh.md itself is carried by its own pointer paragraph, no self-exemption) — the routing page never routes: %s", strings.Join(missing, ", "))
	}
}
