package test

// The verification bar reaches the checks a merge could skip: the page's
// affected Playwright specs, the desktop smoke for every file it runs, and
// the tests that pin the upgrade notes on the assembled tree.

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// confGlob is the scope engine's shell-case glob: * crosses /.
func confGlob(glob string) *regexp.Regexp {
	return regexp.MustCompile("^" + strings.ReplaceAll(regexp.QuoteMeta(glob), `\*`, ".*") + "$")
}

func TestVerifyScopeDeclaresThePostMergeChecks(t *testing.T) {
	root := v1Root(t)
	b, err := os.ReadFile(filepath.Join(root, ".polyforge", "verify-scope.conf"))
	if err != nil {
		t.Fatal(err)
	}
	var scoped, desktop []string
	for _, line := range strings.Split(string(b), "\n") {
		switch {
		case strings.HasPrefix(line, "scoped_command="):
			scoped = append(scoped, strings.TrimPrefix(line, "scoped_command="))
		case strings.HasPrefix(line, "release_check=test-desktop|"):
			desktop = strings.Split(strings.SplitN(line, "|", 3)[1], ",")
		case strings.HasPrefix(line, "check=fragments-composed|"):
			t.Errorf("the fragments-composed check lives in the local gate's groups.tsv, not in verify-scope.conf: %s", line)
		}
	}

	found := false
	for _, s := range scoped {
		glob, cmd, _ := strings.Cut(s, "|")
		if strings.Contains(cmd, "go run ./tools/affected-specs -run") {
			found = true
			if !confGlob(glob).MatchString("apps/desktop/src/renderer/App.tsx") || !confGlob(glob).MatchString("packages/contract/src/index.ts") {
				t.Errorf("the affected-specs scoped_command must be selected by page and shared-package changes, its glob is %q", glob)
			}
		}
	}
	if !found {
		t.Error("a scoped_command= line must run tools/affected-specs -run")
	}

	for _, p := range []string{
		"apps/desktop/src/main/index.ts",
		"apps/desktop/src/preload/index.ts",
		"apps/desktop/src/preload/local-workstation.ts",
	} {
		if _, err := os.Stat(filepath.Join(root, p)); err != nil {
			t.Errorf("%s: %v (the list names files the desktop smoke runs)", p, err)
			continue
		}
		hit := false
		for _, g := range desktop {
			hit = hit || confGlob(g).MatchString(p)
		}
		if !hit {
			t.Errorf("release_check=test-desktop must be selected by %s, its globs are %v", p, desktop)
		}
	}

	items := gateItems(t, root)
	composed, ok := items["G0.fragments-composed"]
	if !ok {
		t.Fatal("tools/gate/groups.tsv must declare G0.fragments-composed")
	}
	for _, want := range []string{"go run ./tools/fragments composed", "./internal/contracttest ./internal/docfrag", "TestDocsQuoteTheWindowSQL", "TestUpgradeFragments", "TestUpgradeSectionsAfterTheLatestTagShareTheNextPatchVersion", "TestDocSetUpgrade", "TestDocsTeachTheThreeMergeRoutes"} {
		if !strings.Contains(composed, want) {
			t.Errorf("G0.fragments-composed must run tools/fragments composed over ./internal/contracttest and the upgrade-notes pins (%q missing): %s", want, composed)
		}
	}
}

// TestVerifyImageShipsThePageSpecsBrowser: the verification image installs
// the chromium of the Playwright the page's specs run (the root lock's
// playwright-core), or the affected-specs scoped command is red there.
func TestVerifyImageShipsThePageSpecsBrowser(t *testing.T) {
	root := v1Root(t)
	lock, err := os.ReadFile(filepath.Join(root, "package-lock.json"))
	if err != nil {
		t.Fatal(err)
	}
	m := regexp.MustCompile(`"node_modules/playwright-core":\s*\{\s*"version":\s*"([^"]+)"`).FindSubmatch(lock)
	if m == nil {
		t.Fatal("package-lock.json resolves no node_modules/playwright-core")
	}
	img, err := os.ReadFile(filepath.Join(root, ".polyforge", "Dockerfile.verify"))
	if err != nil {
		t.Fatal(err)
	}
	if want := "--package=playwright@" + string(m[1]) + " playwright install"; !strings.Contains(string(img), want) {
		t.Errorf(".polyforge/Dockerfile.verify must install the browser of playwright %s (%q): bump it with package-lock.json", m[1], want)
	}
}
