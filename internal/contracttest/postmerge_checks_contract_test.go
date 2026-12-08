package test

// The verification bar reaches the checks a merge used to skip: the page's
// affected Playwright specs, the local host smoke for every file it runs,
// and the tests that pin the upgrade notes on the assembled tree.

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
	var scoped, local, composed []string
	for _, line := range strings.Split(string(b), "\n") {
		switch {
		case strings.HasPrefix(line, "scoped_command="):
			scoped = append(scoped, strings.TrimPrefix(line, "scoped_command="))
		case strings.HasPrefix(line, "release_check=test-local|"):
			local = strings.Split(strings.SplitN(line, "|", 3)[1], ",")
		case strings.HasPrefix(line, "check=fragments-composed|"):
			composed = append(composed, line)
		}
	}

	found := false
	for _, s := range scoped {
		glob, cmd, _ := strings.Cut(s, "|")
		if strings.Contains(cmd, "go run ./tools/affected-specs -run") {
			found = true
			if !confGlob(glob).MatchString("apps/client/src/renderer/App.tsx") || !confGlob(glob).MatchString("packages/shared/src/index.ts") {
				t.Errorf("the affected-specs scoped_command must be selected by page and shared-package changes, its glob is %q", glob)
			}
		}
	}
	if !found {
		t.Error("a scoped_command= line must run tools/affected-specs -run")
	}

	for _, p := range []string{
		"apps/workstation/kiri/start.mjs",
		"apps/workstation/service/http.ts",
		"apps/client/src/preload/index.ts",
		"apps/client/src/preload/local-workstation.ts",
		"apps/client/src/main/local-workstation.ts",
		"apps/client/src/main/local-data.ts",
		"apps/client/src/shared/local-workstation-bridge.ts",
	} {
		if _, err := os.Stat(filepath.Join(root, p)); err != nil {
			t.Errorf("%s: %v (the list names files the local host smoke runs)", p, err)
			continue
		}
		hit := false
		for _, g := range local {
			hit = hit || confGlob(g).MatchString(p)
		}
		if !hit {
			t.Errorf("release_check=test-local must be selected by %s, its globs are %v", p, local)
		}
	}

	if len(composed) != 1 {
		t.Fatalf("one check=fragments-composed line, found %d", len(composed))
	}
	f := strings.SplitN(composed[0], "|", 3)
	if len(f) != 3 || f[1] != "full" || !strings.Contains(f[2], "go run ./tools/fragments composed") ||
		!strings.Contains(f[2], "./internal/...") || !strings.Contains(f[2], "TestUpgradeFragments") {
		t.Errorf("check=fragments-composed must be a full-phase run of tools/fragments composed over ./internal/... and the upgrade-notes pins: %s", composed[0])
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
