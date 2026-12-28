package test

// The documentation drift checks compare each page with the pf surface read from the TS
// sources: the verb table and global flags in apps/pf/src/kernel, the flags the verbs
// define or match, and the AIHub entry's own Go flags, as `pf aihub` hands its arguments
// to it.

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

var (
	guidePfRe   = regexp.MustCompile(`\bpf ([a-z][a-z-]*)`)
	guideFlagRe = regexp.MustCompile(`(?:^|[\s\[(|"'=])(--[a-z][a-z-]*)`)
	// guideSpanRe: the guide's authoring rule keeps commands out of bare prose.
	guideSpanRe = regexp.MustCompile("`([^`\n]+)`")
	// guideInlineRe captures an inline or image link's target; the capture stops at
	// whitespace, so a title is left out.
	guideInlineRe = regexp.MustCompile(`!?\[[^\]]*\]\(\s*<?([^)\s>]*)`)
	// guideRefDefRe captures a reference definition's target.
	guideRefDefRe = regexp.MustCompile(`(?m)^[ \t]{0,3}\[[^\]]+\]:[ \t]*<?([^>\s]+)`)
)

// guideScanned answers the fenced lines and code spans, where the guide names commands,
// each with its 1-based line number.
func guideScanned(body string) [][2]string {
	var out [][2]string
	inFence := false
	for i, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			out = append(out, [2]string{strconv.Itoa(i + 1), line})
			continue
		}
		for _, m := range guideSpanRe.FindAllStringSubmatch(line, -1) {
			out = append(out, [2]string{strconv.Itoa(i + 1), m[1]})
		}
	}
	return out
}

// guideVisible blanks fences and code spans, where a '](' is literal text and no link.
// It keeps the line structure, so an offset still names the guide's own line.
func guideVisible(body string) string {
	lines := strings.Split(body, "\n")
	inFence := false
	for i, line := range lines {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			lines[i] = ""
			continue
		}
		if inFence {
			lines[i] = ""
			continue
		}
		lines[i] = guideSpanRe.ReplaceAllString(line, "")
	}
	return strings.Join(lines, "\n")
}

// guideLine answers the 1-based line of an offset into guideVisible's text.
func guideLine(text string, offset int) int {
	return 1 + strings.Count(text[:offset], "\n")
}

// guideSlug answers a GitHub-style heading slug; the guide's headings are ASCII, so the
// ASCII walk is exact.
func guideSlug(heading string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(heading)) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		case r == ' ':
			b.WriteRune('-')
		}
	}
	return b.String()
}

const pfCLISrc = "apps/pf/src"

var (
	pfVerbRowRe   = regexp.MustCompile(`(?m)^\s*(?:row|own)\('([a-z][a-z-]*)'`)
	pfFlagDefRe   = regexp.MustCompile(`\.(?:string|bool|int|int64|uint|uint64|float|float64|duration|stringList|strings|list|func|var)\w*\(\s*'([a-z][a-z0-9-]*)'`)
	pfFlagVarRe   = regexp.MustCompile(`\.(?:var|func)\(\s*[^,()]+,\s*'([a-z][a-z0-9-]*)'`)
	pfFlagLitRe   = regexp.MustCompile("['\"`](--[a-z][a-z0-9-]*)")
	goFlagRegRe   = regexp.MustCompile(`\.(?:String|Bool|Int|Int64|Uint|Uint64|Float64|Duration|Func)(?:Var)?\([^"\n]*"([a-z][a-z0-9-]*)"`)
	pfGlobalDefRe = regexp.MustCompile(`gfs\.\w+\('([a-z][a-z0-9-]*)'`)
)

// docDriftSets leaves verbFlags empty: the TS verbs build their flag sets when they run,
// so a flag any verb defines (pkg) is allowed for all.
func docDriftSets(t *testing.T) (knownVerbs, global, pkg map[string]bool, verbFlags map[string]map[string]bool) {
	t.Helper()
	root := v1Root(t)
	knownVerbs = map[string]bool{"help": true}
	cmd, err := os.ReadFile(filepath.Join(root, pfCLISrc, "kernel", "command.ts"))
	if err != nil {
		t.Fatalf("read the pf command table: %v", err)
	}
	for _, m := range pfVerbRowRe.FindAllStringSubmatch(string(cmd), -1) {
		knownVerbs[m[1]] = true
	}
	if len(knownVerbs) < 20 {
		t.Fatalf("only %d pf verbs read from %s/kernel/command.ts — the table's shape moved", len(knownVerbs), pfCLISrc)
	}
	global = map[string]bool{"--help": true, "--h": true}
	runSrc, err := os.ReadFile(filepath.Join(root, pfCLISrc, "kernel", "run.ts"))
	if err != nil {
		t.Fatalf("read the pf global flags: %v", err)
	}
	for _, m := range pfGlobalDefRe.FindAllStringSubmatch(string(runSrc), -1) {
		global["--"+m[1]] = true
	}
	if !global["--json"] || !global["--config"] {
		t.Fatalf("the pf global flag set read from %s/kernel/run.ts lacks --json or --config: %v", pfCLISrc, global)
	}
	pkg = map[string]bool{}
	scan := func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".ts") {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for _, re := range []*regexp.Regexp{pfFlagDefRe, pfFlagVarRe} {
			for _, m := range re.FindAllStringSubmatch(string(raw), -1) {
				pkg["--"+m[1]] = true
			}
		}
		for _, m := range pfFlagLitRe.FindAllStringSubmatch(string(raw), -1) {
			pkg[m[1]] = true
		}
		return nil
	}
	verbs, err := filepath.Glob(filepath.Join(root, "packages", "*", "src", "verbs"))
	if err != nil {
		t.Fatal(err)
	}
	cli := filepath.Join(root, pfCLISrc)
	for _, dir := range append(verbs, cli) {
		if dir == filepath.Join(cli, "verbs") {
			continue
		}
		if err := filepath.WalkDir(dir, scan); err != nil {
			t.Fatalf("scan %s: %v", dir, err)
		}
	}
	// `pf aihub` hands its arguments to the AIHub binary, so these are its flags
	aihubSrcs, err := filepath.Glob(filepath.Join(root, "internal", "aihub", "*.go"))
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range aihubSrcs {
		if strings.HasSuffix(p, "_test.go") {
			continue
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		for _, m := range goFlagRegRe.FindAllStringSubmatch(string(raw), -1) {
			pkg["--"+m[1]] = true
		}
	}
	if len(pkg) < 40 {
		t.Fatalf("only %d flags read from the pf sources — the extraction lost its subject", len(pkg))
	}
	return knownVerbs, global, pkg, map[string]map[string]bool{}
}

// docDriftCheck requires that every `pf <verb>` and `--flag` in a code span or fence is
// known, and that every relative link resolves: a same-file #anchor to one of the page's
// headings, a path under dir. Cross-file fragments are not checked, and neither are
// sub-action names, which exist only as switch arms.
func docDriftCheck(t *testing.T, name, dir, body string) (checkedVerbs, checkedFlags, checkedLinks, skippedLinks int, bad []string) {
	t.Helper()
	knownVerbs, global, pkg, verbFlags := docDriftSets(t)
	var checkedVerbsN, checkedFlagsN int
	for _, entry := range guideScanned(body) {
		lineNo, line := entry[0], entry[1]
		locs := guidePfRe.FindAllStringSubmatchIndex(line, -1)
		for i, loc := range locs {
			verb := line[loc[2]:loc[3]]
			if !knownVerbs[verb] {
				bad = append(bad, name+":"+lineNo+": pf "+verb+" is not a pf verb (not in `pf help`) — the page names a verb that does not exist")
				continue
			}
			checkedVerbsN++
			end := len(line)
			if i+1 < len(locs) {
				end = locs[i+1][0]
			}
			seg := line[loc[1]:end]
			// stop at a shell boundary: what follows |, ; or # is another word
			if j := strings.IndexAny(seg, "|;#"); j >= 0 && !strings.Contains(seg[:j], "[") {
				seg = seg[:j]
			}
			for _, m := range guideFlagRe.FindAllStringSubmatch(seg, -1) {
				f := m[1]
				checkedFlagsN++
				known := global[f] || pkg[f] || verbFlags[verb][f]
				if !known {
					bad = append(bad, name+":"+lineNo+": pf "+verb+" "+f+" is not a flag of that verb (not in `pf help "+verb+"`) — the page names a flag that does not exist")
				}
			}
		}
	}

	// A `#` line inside a fence is shell text, not a heading.
	anchors := map[string]bool{}
	inFence := false
	for _, line := range strings.Split(body, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if h := strings.TrimLeft(line, " \t"); strings.HasPrefix(h, "#") {
			anchors[guideSlug(strings.TrimSpace(strings.TrimLeft(h, "#")))] = true
		}
	}
	// Links are scanned over the whole body: one whose [text] wraps onto the next line
	// is still one link.
	visible := guideVisible(body)
	checkTarget := func(where, target string) {
		if strings.HasPrefix(target, "#") {
			if !anchors[guideSlug(target[1:])] {
				bad = append(bad, where+": #"+target[1:]+" matches no heading of the page — the link is dead")
			}
			return
		}
		path := target
		if i := strings.Index(path, "#"); i >= 0 {
			path = path[:i]
		}
		if path == "" {
			return
		}
		if _, err := os.Stat(filepath.Join(dir, path)); err != nil {
			bad = append(bad, where+": "+target+" resolves to no file or directory under "+filepath.ToSlash(dir)+" — the link is dead")
		}
	}
	for _, m := range guideInlineRe.FindAllStringSubmatchIndex(visible, -1) {
		target := visible[m[2]:m[3]]
		if strings.Contains(target, "://") || strings.HasPrefix(target, "mailto:") {
			skippedLinks++ // absolute URL: not the page's business
			continue
		}
		checkedLinks++
		checkTarget(name+":"+strconv.Itoa(guideLine(visible, m[0])), target)
	}
	for _, m := range guideRefDefRe.FindAllStringSubmatchIndex(visible, -1) {
		target := visible[m[2]:m[3]]
		if strings.Contains(target, "://") || strings.HasPrefix(target, "mailto:") {
			continue // absolute URL: not the page's business
		}
		checkTarget(name+":"+strconv.Itoa(guideLine(visible, m[0]))+" (reference definition)", target)
	}
	// Exact, not a floor: a link shape the regex missed fails here instead of passing
	// vacuously.
	if n := strings.Count(visible, "]("); n != checkedLinks+skippedLinks {
		bad = append(bad, fmt.Sprintf("%s carries %d '](' link shapes outside fences and code spans, but the scan examined %d (%d checked, %d skipped as absolute URLs) — the scan lost links", name, n, checkedLinks+skippedLinks, checkedLinks, skippedLinks))
	}
	return checkedVerbsN, checkedFlagsN, checkedLinks, skippedLinks, bad
}

func TestUserGuideNoDrift(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, "docs", "user-guide.md"))
	if err != nil || len(raw) == 0 {
		t.Fatalf("docs/user-guide.md is the drift check's subject and the repo must carry it: %v", err)
	}
	checkedVerbs, checkedFlags, _, _, bad := docDriftCheck(t, "docs/user-guide.md", filepath.Join(root, "docs"), string(raw))
	// A scan that lost its subject would pass vacuously.
	if checkedVerbs < 10 {
		t.Errorf("only %d pf commands scanned in docs/user-guide.md — the scan lost its subject", checkedVerbs)
	}
	if checkedFlags < 10 {
		t.Errorf("only %d flags scanned in docs/user-guide.md — the scan lost its subject", checkedFlags)
	}
	if len(bad) > 0 {
		t.Fatalf("docs/user-guide.md drifted from the pf surface:\n%s", strings.Join(bad, "\n"))
	}
}

var docsSetPages = []string{
	"docs/concepts.md",
	"docs/install.md",
	"docs/quickstart-developers.md",
	"docs/getting-started.md",
	"docs/extending.md",
	"docs/bundles.md",
	"docs/architecture.md",
	"docs/contributing.md",
	"docs/reference/commands.md",
	"docs/reference/config.md",
	"docs/reference/uds-routes.md",
	"docs/reference/failure-codes.md",
	"docs/reference/release.md",
}

func TestDocsSetNoDrift(t *testing.T) {
	root := v1Root(t)
	for _, p := range docsSetPages {
		t.Run(p, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(root, p))
			if err != nil {
				t.Fatalf("polyforge#254's doc set must carry %s: %v", p, err)
			}
			if len(raw) == 0 {
				t.Fatalf("%s is empty: a documentation page is a document, not a placeholder", p)
			}
			body := string(raw)
			nonASCII, total := 0, 0
			for _, r := range body {
				total++
				if r > 0x7f {
					nonASCII++
				}
			}
			if nonASCII*4 > total {
				t.Fatalf("%s is English-only (no bilingual pages); %d of %d runes are non-ASCII", p, nonASCII, total)
			}
			dir := filepath.Dir(filepath.Join(root, p))
			_, _, _, _, bad := docDriftCheck(t, p, dir, body)
			if len(bad) > 0 {
				t.Fatalf("%s drifted from the pf surface:\n%s", p, strings.Join(bad, "\n"))
			}
		})
	}
}

func TestGettingStartedRejectsDocumentationDrift(t *testing.T) {
	dir := filepath.Join(v1Root(t), "docs")
	real, err := os.ReadFile(filepath.Join(dir, "getting-started.md"))
	if err != nil {
		t.Fatalf("polyforge#166: docs/getting-started.md is the drift check's subject and the repo must carry it: %v", err)
	}
	if _, _, _, _, bad := docDriftCheck(t, "docs/getting-started.md", dir, string(real)); len(bad) > 0 {
		t.Fatalf("the delivered mainline page must pass the drift check:\n%s", strings.Join(bad, "\n"))
	}
	if _, _, _, _, bad := docDriftCheck(t, "docs/getting-started.md", dir, string(real)+"\n\nRun `pf frobnicate` to recalibrate the sockets.\n"); len(bad) == 0 {
		t.Fatalf("the drift check must FAIL a mainline revision naming a pf verb that does not exist (pf frobnicate)")
	}
	if _, _, _, _, bad := docDriftCheck(t, "docs/getting-started.md", dir, string(real)+"\n\nRun `pf submit <WI_ID> --no-such-flag` to file it.\n"); len(bad) == 0 {
		t.Fatalf("the drift check must FAIL a mainline revision naming a pf flag that does not exist (--no-such-flag)")
	}
	if _, _, _, _, bad := docDriftCheck(t, "docs/getting-started.md", dir, string(real)+"\n\nSee [the missing handbook](no-such-doc-w91.md) for detail.\n"); len(bad) == 0 {
		t.Fatalf("the drift check must FAIL a mainline revision carrying a relative link that resolves to no file (no-such-doc-w91.md)")
	}
}

func TestDocsSetCoversEveryDocsGuide(t *testing.T) {
	dir := filepath.Join(v1Root(t), "docs")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("polyforge#166: read docs/: %v", err)
	}
	listed := map[string]bool{}
	for _, p := range docsSetPages {
		listed[p] = true
	}
	// The upgrade history is pinned by TestDocSetUpgradeAppendOnly, zh.md is not an
	// English page and the user guide has its own drift check.
	excluded := map[string]bool{
		"docs/upgrade.md":    true,
		"docs/zh.md":         true,
		"docs/user-guide.md": true,
	}
	var missing []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".md") {
			continue
		}
		rel := "docs/" + e.Name()
		if !listed[rel] && !excluded[rel] {
			missing = append(missing, rel)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("polyforge#166: every top-level docs page must be a docsSetPages page (drift-checked) or a named exclusion — unregistered: %s", strings.Join(missing, ", "))
	}
}

func extendingSubsections(t *testing.T) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "docs", "extending.md"))
	if err != nil {
		t.Fatalf("read docs/extending.md: %v", err)
	}
	var subs []string
	for _, line := range strings.Split(string(raw), "\n") {
		if s, ok := strings.CutPrefix(line, "### "); ok {
			subs = append(subs, s)
		}
	}
	return subs
}

func TestHelpExtensionsIndexesTheExtendingSubsections(t *testing.T) {
	src := w68Raw(t, pfCLISrc+"/kernel/command.ts")
	block := regexp.MustCompile(`(?s)const extensionPoints: readonly \[string, string\]\[\] = \[(.*?)\n\];`).FindStringSubmatch(src)
	if block == nil {
		t.Fatalf("%s/kernel/command.ts carries no extensionPoints table", pfCLISrc)
	}
	var whats, got []string
	for _, m := range regexp.MustCompile(`\['((?:[^'\\]|\\.)*)', '((?:[^'\\]|\\.)*)'\]`).FindAllStringSubmatch(block[1], -1) {
		whats = append(whats, m[1])
		got = append(got, m[2])
	}
	want := extendingSubsections(t)
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("help index subsections %q, want exactly the docs/extending.md subsections %q (one line each, same order)", got, want)
	}
	joined := strings.Join(whats, "\n")
	if !strings.Contains(joined, `projects/<hub>/<project>.json memory_policy`) {
		t.Fatalf("the index does not name the memory policy table:\n%s", joined)
	}
	if strings.Contains(joined, "summarize") {
		t.Fatalf("the index still names the removed [summarize] keys:\n%s", joined)
	}
	if !strings.Contains(src, "Daily-use guide: docs/user-guide.md") {
		t.Fatal("the extensions index must name the daily-use guide (docs/user-guide.md, polyforge#241)")
	}
	if len(want) != 10 {
		t.Fatalf("docs/extending.md has %d subsections %q, want the 10 inventory items", len(want), want)
	}
}
