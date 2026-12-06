package test

// docs_drift_contract_test.go: the documentation drift checks that lived in
// the Go pf's CLI and driver packages (user_guide_drift_test.go,
// docs_drift_test.go, help_extensions_test.go, status_retry_docs_test.go,
// w371_text_contract_test.go), moved here when the Go pf was deleted
// (polyforge#286 dev.29 GS). They read only repository files; the pf
// surface they compare against is the TS pf's, read from its sources:
//
//   - the verbs: the rows of packages/pf-cli/src/kernel/command.ts (the
//     table `pf help` prints), plus help;
//   - the flags: the global flag set of packages/pf-cli/src/kernel/run.ts
//     and every flag a pf-cli source defines (`.string('x'`, `.bool('x'`,
//     …) or matches as a literal ('--x'), plus the AIHub entry's own Go
//     flag registrations (internal/aihub, `pf aihub` hands its arguments
//     to it) — the Go check's package-wide literal allowance, made over
//     the TS tree;
//   - StatusJob's fields: the contract type
//     (packages/pf-core/src/contract/cli.ts);
//   - the extensions index: command.ts's extensionPoints.
//
// The page bars themselves are unchanged: every `pf <verb>` and `--flag` a
// page names in a code span or fenced block exists, every relative link
// resolves, the doc set covers every top-level docs page.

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
	// guideSpanRe is one single-backtick code span on a non-fence line
	// (the guide's authoring rule: commands never sit in bare prose).
	guideSpanRe = regexp.MustCompile("`([^`\n]+)`")
	// guideInlineRe is an inline or image markdown link's target
	// ([text](target), ![alt](target)); a title after the target is
	// ignored (the capture stops at whitespace).
	guideInlineRe = regexp.MustCompile(`!?\[[^\]]*\]\(\s*<?([^)\s>]*)`)
	// guideRefDefRe is a reference-definition link's target
	// (^  [label]: target).
	guideRefDefRe = regexp.MustCompile(`(?m)^[ \t]{0,3}\[[^\]]+\]:[ \t]*<?([^>\s]+)`)
)

// guideScanned answers the guide's scanned text, one entry per scanned
// line, each carrying its 1-based guide line number: fenced-block lines
// whole, code spans per span. That is where the guide names commands
// (its format contract); prose like "the pf binary" names no verb.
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

// guideVisible answers the guide's link-visible text: the whole
// body, line structure preserved (only line contents are blanked,
// never a newline), with fenced-block lines and single-backtick code
// spans blanked. That is the prose a markdown renderer sees — where
// links live; a '](' inside a fence or a code span is literal text,
// not a link. Preserving the line structure keeps every offset's line
// number the guide's own (guideLine).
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

// guideLine answers the 1-based line number of an offset into a text
// whose line structure matches the guide's (guideVisible preserves
// it, so a visible-body offset names the guide's own line).
func guideLine(text string, offset int) int {
	return 1 + strings.Count(text[:offset], "\n")
}

// guideSlug answers a GitHub-style heading slug: lowercase, word
// characters and hyphens kept, spaces to hyphens, other punctuation
// dropped. The guide's headings are ASCII words and hyphens (its own
// authoring rule), so the ASCII walk is exact.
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

// pfCLISrc is the TS pf CLI's source tree.
const pfCLISrc = "packages/pf-cli/src"

var (
	pfVerbRowRe   = regexp.MustCompile(`(?m)^\s*(?:row|own)\('([a-z][a-z-]*)'`)
	pfFlagDefRe   = regexp.MustCompile(`\.(?:string|bool|int|int64|uint|uint64|float|float64|duration|stringList|strings|list|func|var)\w*\(\s*'([a-z][a-z0-9-]*)'`)
	pfFlagVarRe   = regexp.MustCompile(`\.(?:var|func)\(\s*[^,()]+,\s*'([a-z][a-z0-9-]*)'`)
	pfFlagLitRe   = regexp.MustCompile("['\"`](--[a-z][a-z0-9-]*)")
	goFlagRegRe   = regexp.MustCompile(`\.(?:String|Bool|Int|Int64|Uint|Uint64|Float64|Duration|Func)(?:Var)?\([^"\n]*"([a-z][a-z0-9-]*)"`)
	pfGlobalDefRe = regexp.MustCompile(`gfs\.\w+\('([a-z][a-z0-9-]*)'`)
)

// docDriftSets answers the known-surface sets every documented page's
// drift check compares against (see the file comment). verbFlags stays
// empty: the TS verbs build their flag sets when they run, so the
// per-verb allowance is the package-wide one (pkg), as the Go check's
// sub-action literal scan already allowed.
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
	err = filepath.WalkDir(filepath.Join(root, pfCLISrc), func(p string, d fs.DirEntry, err error) error {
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
	})
	if err != nil {
		t.Fatalf("scan %s: %v", pfCLISrc, err)
	}
	// `pf aihub` hands its arguments to the AIHub binary: its flags (the
	// server's and the local store subcommands') are pf aihub's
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

// docDriftCheck checks one documented page's body against the pf
// surface — the core of TestUserGuideNoDrift and TestDocsSetNoDrift
// (docs_drift_test.go), so the doc set and the guide meet the same bar:
//
//   - every `pf <verb>` the page names in a code span or fenced block
//     is a verb of the CLI (docDriftSets' registry);
//   - every `--flag` inside a `pf <verb>` segment (to the next `pf `
//     start or a shell boundary |;#, skill_flags_test.go's
//     segmentation) is known to the CLI: the global flag set, the
//     flag a pf-cli source defines or matches (docDriftSets), or one
//     of the AIHub entry's own flags;
//   - every markdown link target — inline, image or reference
//     definition — resolves: absolute URLs are skipped, a same-file
//     #anchor must slug-match one of the page's own #-headings, and a
//     path target (its #fragment stripped) must exist under the page's
//     own directory (dir). Cross-file
//     fragments are not checked: path existence is the bar.
//
// name is the page's repo-relative path (error messages carry it).
// Sub-action names (the word after file, ops, watch, result) are
// intentionally not checked: the spec's bar is verbs and flags, and no
// sub-action registry exists as data — they are switch arms.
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
			// stop at a shell boundary: anything after |, ; or # belongs
			// to another word (another command, a slug, a comment).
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

	// The page's own #-headings, as slugs, for same-file anchors.
	// Fenced lines are skipped: a `#` line inside a fence is shell text,
	// not a heading.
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
	// Links are scanned over the whole visible body, not per line: a
	// link whose [text] wraps onto the next line is still one link, and
	// its line number comes from its offset (guideLine).
	visible := guideVisible(body)
	// checkTarget verifies one relative target: a same-file #anchor
	// must slug-match one of the page's own headings; a path target
	// (its #fragment stripped) must resolve under the page's dir.
	// Absolute URLs never reach here (the callers skip them).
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
	// The links guard is exact, not a floor: every '](' a renderer
	// sees outside fences and code spans is one inline or image link,
	// and the scan must have examined exactly that many (checked, or
	// skipped as an absolute URL). A link shape the regex missed fails
	// here instead of passing vacuously.
	if n := strings.Count(visible, "]("); n != checkedLinks+skippedLinks {
		bad = append(bad, fmt.Sprintf("%s carries %d '](' link shapes outside fences and code spans, but the scan examined %d (%d checked, %d skipped as absolute URLs) — the scan lost links", name, n, checkedLinks+skippedLinks, checkedLinks, skippedLinks))
	}
	return checkedVerbsN, checkedFlagsN, checkedLinks, skippedLinks, bad
}

// TestUserGuideNoDrift is the drift check over docs/user-guide.md:
// every pf verb and flag the guide names exists in the real surface and
// every link resolves (docDriftCheck; the sanity floors below guard
// the scan against losing its subject).
func TestUserGuideNoDrift(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, "docs", "user-guide.md"))
	if err != nil || len(raw) == 0 {
		t.Fatalf("docs/user-guide.md is the drift check's subject and the repo must carry it: %v", err)
	}
	checkedVerbs, checkedFlags, _, _, bad := docDriftCheck(t, "docs/user-guide.md", filepath.Join(root, "docs"), string(raw))
	// Sanity floor: a scan that lost its subject (a broken extraction)
	// would pass vacuously — the counts guard it, the same way
	// skill_flags_test.go's `checked < 20` does.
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

// docsSetPages is the explicit page list: every page polyforge#254
// added to or moved into docs/ (the plan's names, the spec's
// destinations). A page renamed or added without this list noticing is
// a finding here waiting to happen — add it to the list.
var docsSetPages = []string{
	"docs/concepts.md",
	"docs/install.md",
	"docs/quickstart-developers.md",
	"docs/quickstart-macos.md",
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

// TestDocsSetNoDrift: every page of the doc set exists, is non-empty,
// is English-only, names only real pf verbs and flags, and carries
// only resolving links (docDriftCheck — the same bar the user guide
// meets).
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
			// English-only (the w241 guide's assertion pattern).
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
			// verbs, flags, links — the same check the guide meets.
			dir := filepath.Dir(filepath.Join(root, p))
			_, _, _, _, bad := docDriftCheck(t, p, dir, body)
			if len(bad) > 0 {
				t.Fatalf("%s drifted from the pf surface:\n%s", p, strings.Join(bad, "\n"))
			}
		})
	}
}

// docsConceptsTerms are the sixteen grill-summary terms
// (artifacts/spec.md's newcomer-manual requirement): the concepts page
// must define every one — the regexes match the term (or its compound)
// on the whitespace-normalized body.
var docsConceptsTerms = []struct{ term, re string }{
	{"capsule", `(?i)\bcapsule\b`},
	{"work item", `(?i)\bwork\s+item\b`},
	{"workflow", `(?i)\bworkflow\b`},
	{"lane", `(?i)\blane\b`},
	{"memory", `(?i)\bmemory\b`},
	{"step", `(?i)\bstep\b`},
	{"result delivery", `(?i)\bresult\s+delivery\b`},
	{"project", `(?i)\bproject\b`},
	{"workspace", `(?i)\bworkspace\b`},
	{"machine (work machine)", `(?i)\bmachine\b`},
	{"repo mapping", `(?i)\brepo\s+mapping\b`},
	{"data plane", `(?i)\bdata\s+plane\b`},
	{"execution plane", `(?i)\bexecution\s+plane\b`},
	{"aihub (vs daemon)", `(?i)\baihub\b`},
	{"bundle", `(?i)\bbundle\b`},
	{"gate", `(?i)\bgate\b`},
	{"rewind", `(?i)\brewind\b`},
	{"claim", `(?i)\bclaim\b`},
	{"decision feed", `(?i)\bdecision\s+feed\b`}, // replaced the retired chat identity
	{"DaemonHost (Host)", `\bDaemonHost\b`},
	{"ProfileCell (Cell)", `\bProfileCell\b`},
	{"effective connection", `(?i)\beffective\s+connection\b`},
}

// TestDocsConceptsCarriesSixteenTerms: the required-topic check —
// docs/concepts.md, the newcomer manual doubling as glossary, defines
// every term a newcomer meets, and carries the where-to-find-what
// mapping into the doc set.
func TestDocsConceptsCarriesSixteenTerms(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "docs", "concepts.md"))
	if err != nil {
		t.Fatalf("read docs/concepts.md: %v", err)
	}
	norm := regexp.MustCompile(`\s+`).ReplaceAllString(string(raw), " ")
	if !regexp.MustCompile(`(?i)where\s+to\s+find`).MatchString(norm) {
		t.Fatal("docs/concepts.md must carry the where-to-find-what mapping into the doc set; it is absent")
	}
	var missing []string
	for _, c := range docsConceptsTerms {
		if !regexp.MustCompile(c.re).MatchString(norm) {
			missing = append(missing, c.term)
		}
	}
	if len(missing) > 0 {
		t.Fatalf("docs/concepts.md is the newcomer manual doubling as glossary and must define every term a newcomer meets — it never names: %s", strings.Join(missing, ", "))
	}
}

// TestW91GettingStartedDriftRedSide (polyforge#166 u4): the mainline page
// meets the same drift bar as every other doc-set page. The delivered page
// passes; a planted revision naming a pf verb the CLI does not have fails
// naming the drifted verb, and one carrying a relative link that resolves to
// no file fails naming the dead link. docDriftCheck is the one
// implementation (TestDocsSetNoDrift runs it over the real page), so no
// throwaway tree copy is needed here.
func TestW91GettingStartedDriftRedSide(t *testing.T) {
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

// TestW91MainlineWorkstationAnchors (polyforge#166 u4, review r1#4): the
// drift check strips a cross-file fragment, so it never proves the mainline
// page's workstation.md anchors land on real headings. Every
// `workstation.md#<frag>` the page names must slug-match an actual heading
// of docs/workstation.md — a renamed section would otherwise leave the
// newcomer with a dead link.
func TestW91MainlineWorkstationAnchors(t *testing.T) {
	dir := filepath.Join(v1Root(t), "docs")
	page, err := os.ReadFile(filepath.Join(dir, "getting-started.md"))
	if err != nil {
		t.Fatalf("polyforge#166: docs/getting-started.md is the mainline page: %v", err)
	}
	station, err := os.ReadFile(filepath.Join(dir, "workstation.md"))
	if err != nil {
		t.Fatalf("polyforge#166: docs/workstation.md is the anchor's owner: %v", err)
	}
	slugs := map[string]bool{}
	inFence := false
	for _, line := range strings.Split(string(station), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		h := strings.TrimLeft(line, " \t")
		if !strings.HasPrefix(h, "#") {
			continue
		}
		slugs[guideSlug(strings.TrimSpace(strings.TrimLeft(h, "#")))] = true
	}
	frags := regexp.MustCompile(`workstation\.md#([A-Za-z0-9_-]+)`).FindAllStringSubmatch(string(page), -1)
	if len(frags) == 0 {
		t.Fatalf("polyforge#166: docs/getting-started.md links no workstation.md section — the mainline points the newcomer at the mechanism's owner")
	}
	for _, m := range frags {
		if !slugs[m[1]] {
			t.Fatalf("docs/getting-started.md's workstation.md#%s matches no heading of docs/workstation.md — the link is dead (the drift check drops cross-file fragments; this is the check that keeps them real)", m[1])
		}
	}
}

// TestDocsSetCoversEveryDocsGuide (polyforge#166 u4, review r1#2): the
// drift check's subject set is a promise about the real tree — every
// top-level docs/*.md page is a page of the doc set, or one of the
// exclusions that carries its own check. It reads the directory, not any
// source text, so a new top-level page that nothing registers is red here.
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
	// Pages deliberately outside the doc set: the append-only upgrade
	// history (its frozen prefix pinned by TestW254UpgradeAppendOnly), the Chinese
	// routing page (not an English page) and the user guide (its own drift
	// check, TestUserGuideNoDrift).
	excluded := map[string]bool{
		"docs/upgrade.md":    true,
		"docs/zh.md":         true,
		"docs/user-guide.md": true,
		// the retired v0.2.x workstation image's page: it documents what a
		// published v0.2.x image runs (pf supervise, pf components), verbs
		// the TS pf does not have (polyforge#286 dev.29)
		"docs/workstation.md": true,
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

// extendingSubsections answers the `### ` headings of docs/extending.md
// (the extension-point index page), in order.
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

// TestHelpExtensionsIndexesTheExtendingSubsections (polyforge#229): `pf
// help extensions` — command.ts's extensionPoints and printExtensions —
// indexes every docs/extending.md subsection once, in order, names the
// memory policy key, and points at the daily-use guide. (dev.30 DEL took
// the [summarize] keys and their subsection out: nine items now.)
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
	if !strings.Contains(joined, `cli.toml [memory_policy."<path>".<entry>]`) {
		t.Fatalf("the index does not name the memory policy table:\n%s", joined)
	}
	if strings.Contains(joined, "summarize") {
		t.Fatalf("the index still names the removed [summarize] keys:\n%s", joined)
	}
	if !strings.Contains(src, "Daily-use guide: docs/user-guide.md") {
		t.Fatal("the extensions index must name the daily-use guide (docs/user-guide.md, polyforge#241)")
	}
	if len(want) != 9 {
		t.Fatalf("docs/extending.md has %d subsections %q, want the 9 inventory items", len(want), want)
	}
}

// statusJobSource is where StatusJob's wire fields are declared for the TS
// pf (hand-maintained since dev.30).
const statusJobSource = "packages/pf-core/src/contract/cli.ts"

// statusJobFields answers the JSON field names of the StatusJob type.
func statusJobFields(t *testing.T) map[string]bool {
	t.Helper()
	src := w68Raw(t, statusJobSource)
	body := regexp.MustCompile(`(?s)export interface StatusJob \{(.*?)\n\}`).FindStringSubmatch(src)
	if body == nil {
		t.Fatalf("%s declares no StatusJob interface", statusJobSource)
	}
	tags := map[string]bool{}
	for _, m := range regexp.MustCompile(`(?m)^\s*(?:readonly\s+)?"?([a-z_][a-z0-9_]*)"?\??:`).FindAllStringSubmatch(body[1], -1) {
		tags[m[1]] = true
	}
	if len(tags) < 5 {
		t.Fatalf("only %d StatusJob fields read from %s — the declaration's shape moved", len(tags), statusJobSource)
	}
	return tags
}

func TestStatusRetryFieldsDocumented(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, "docs/reference/uds-routes.md"))
	if err != nil {
		t.Fatal(err)
	}
	var row string
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(line, "| GET | `/status` |") {
			row = line
		}
	}
	if row == "" {
		t.Fatalf("docs/reference/uds-routes.md has no GET /status row")
	}
	tags := statusJobFields(t)
	// the retry fields are this change's own; the step-wait counters
	// (wait_calls / wait_seconds) are pinned wherever StatusJob carries
	// them (they land with the wait-call change); pause_settled is the
	// upgrade drain's settled-pause marker (polyforge#286)
	for _, f := range []struct {
		tag      string
		required bool
	}{{"retry_in_sec", true}, {"retry_cause", true}, {"wait_calls", false}, {"wait_seconds", false}, {"pause_settled", true}} {
		if !tags[f.tag] {
			if f.required {
				t.Errorf("StatusJob (%s) has no `%s` field", statusJobSource, f.tag)
			}
			continue
		}
		if !strings.Contains(row, "`"+f.tag+"`") {
			t.Errorf("the GET /status row must name StatusJob's `%s` field:\n%s", f.tag, row)
		}
	}
}

func TestCountedFailureItemKeepsTheLatterNextToItsSubject(t *testing.T) {
	root := v1Root(t)
	raw, err := os.ReadFile(filepath.Join(root, "docs/design/polyforge-vnext/01-workflow-skills.md"))
	if err != nil {
		t.Fatal(err)
	}
	const clause = "`rate_limited` and `upstream_transient` are not counted (for the latter, "
	if !strings.Contains(string(raw), clause) {
		t.Fatalf("01-workflow-skills.md: \"(for the latter, …)\" must directly follow the upstream_transient clause it refers to")
	}
}

func TestW371TextContract(t *testing.T) {
	for rel, wants := range map[string][]string{
		"workflows/develop/workflow.yaml": {
			// (its heavy admission: internal/contracttest/w403_develop_grill_e2e_contract_test.go)
			"skill: verify", "waivable: true",
		},
		"workflows/develop/README.md": {
			// workflow contract v2 PR 12: the build's unit runs ride along
			"runs `verify.py --tier auto --unit-runs artifacts/build/units.json --analysis artifacts/build/change-analysis.json` (in each repo's verification container when it declares one, else on the host; each unit's green run again, beside the light plan and the change analysis's listed tests",
			"a denied dispatch waits in the daemon's queue, no process, no budget",
			// a red the agent cannot place is never passed: the owner's call
			"a red it can place on the change FAILs to `build`; a red it cannot place is the owner's call",
			// contract 3's `incomplete` with the log tail: blocked, then the owner
			"Exit 2 is retried, then `blocked`.",
			"the step hands off `blocked`; fix the machine, then write to the work item (or `pf resume`)",
		},
		// the pre-written line and the agent's rules (contract 4: the skill's)
		"workflows/_shared/skills/verify.md": {
			"`\"$PF_PYTHON\" \"$PF_SHARED_DIR/scripts/verify.py\" --tier auto --unit-runs artifacts/build/units.json --analysis artifacts/build/change-analysis.json --json --out artifacts/verify/result.json`",
			"an `integration_fix` ticket (an integration batch's fix ticket) runs the full bar; every other ticket the light one",
			"a missing or unparseable analysis is this gate's FAIL",
			"run any other build, lint or test command, or re-run one check by hand; hand off `done` on a red you could not place",
			"A red you cannot place: `pf step ask` the owner with the red checks, the log tails and your reading, then end your turn",
			"still 2: hand off `blocked`, the result's `summary` and the last log's tail in the body",
		},
		"docs/concepts.md": {
			"### The light verification", "`verify.py --tier auto`", "`merge-base HEAD origin/<default>`",
			"the change analysis's listed tests run beside the plan, add-only, under the analysis's supplement cap",
			"A denied dispatch is **queued**: it runs no process, spends no budget and holds no job slot",
		},
		"docs/reference/config.md": {
			"| `max_concurrent_bars` | — | `2` |", "| `bar_load_threshold` | — | cores − 4 (at least `1`) |",
			"### A step's agents — under the step's own id", "Develop's verification runs `verify.py` on its own key, else the project default, else the host default chain",
		},
		// the /status job row; the watch snapshot's projection left with workflow contract v2 change 20
		"docs/reference/uds-routes.md": {"`verify_queue: {position, reason, since}`"},
		"docs/reference/commands.md":   {"`pf ops status` then shows a `VERIFY` column", "## The verification bar — `verify.py`'s mechanical run"},
	} {
		got := w68Flat(t, rel)
		for _, w := range wants {
			if !strings.Contains(got, strings.Join(strings.Fields(w), " ")) {
				t.Errorf("%s must state %q", rel, w)
			}
		}
	}
	// the daemon-run verification is stated nowhere as current
	for _, rel := range []string{"docs/concepts.md", "docs/reference/config.md", "docs/reference/commands.md", "docs/contributing.md"} {
		got := w68Flat(t, rel)
		for _, gone := range []string{"verify_deadline", "The verification gate run by the daemon", "`executor: daemon` verification step"} {
			if strings.Contains(got, gone) {
				t.Errorf("%s still states the deleted daemon-run verification: %q", rel, gone)
			}
		}
	}
	if _, err := os.Stat(filepath.Join(v1Root(t), "workflows", "_shared", "steps", "verify-judge.md")); !os.IsNotExist(err) {
		t.Errorf("the verify-judge definition left with the verify action: %v", err)
	}
}
