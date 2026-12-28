package test

import (
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestUserHelpExtensionsNamesGuide: a freshly-installed user exploring
// help meets the extensions topic, and it names the guide as the
// daily-use guide — the discovery chain chat → skill → help → guide.
func TestUserHelpExtensionsNamesGuide(t *testing.T) {
	bins := v1Bins(t)
	out, err := exec.Command(filepath.Join(bins, "pf"), "help", "extensions").Output()
	if err != nil {
		t.Fatalf("pf help extensions: %v", err)
	}
	body := string(out)
	if !strings.Contains(body, "docs/user-guide.md") {
		t.Fatalf("`pf help extensions` must name docs/user-guide.md as the daily-use guide (the discovery chain chat → skill → help → guide); its output carries no guide pointer:\n%s", body)
	}
	if !regexp.MustCompile(`(?i)daily[\s-]?use`).MatchString(body) {
		t.Fatalf("`pf help extensions` must name the guide as the daily-use guide, not merely list it; its output never says daily use:\n%s", body)
	}
}
