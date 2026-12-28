package test

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
	"time"
)

func w320bAnchored(raw string) string {
	lines := strings.Split(raw, "\n")
	today := time.Now().UTC().Truncate(24 * time.Hour)
	for i, ln := range lines {
		s := strings.TrimSpace(ln)
		if !strings.HasPrefix(s, "exempt=") {
			continue
		}
		f := strings.Split(strings.TrimPrefix(s, "exempt="), "|")
		if len(f) != 6 {
			continue
		}
		from, err1 := time.Parse("2006-01-02", strings.TrimSpace(f[4]))
		expires, err2 := time.Parse("2006-01-02", strings.TrimSpace(f[5]))
		if err1 != nil || err2 != nil {
			continue
		}
		f[4] = today.Format("2006-01-02")
		f[5] = today.Add(expires.Sub(from)).Format("2006-01-02")
		lines[i] = "exempt=" + strings.Join(f, "|")
	}
	return strings.Join(lines, "\n")
}

func TestAuditExemptionsCoverBaseline(t *testing.T) {
	root := w320aRoot(t)
	raw, err := os.ReadFile(filepath.Join(root, ".polyforge", "audit-exemptions.conf"))
	if err != nil {
		t.Fatalf("the repository commits its exemption ledger: %v", err)
	}
	ledger := filepath.Join(t.TempDir(), "audit-exemptions.conf")
	if err := os.WriteFile(ledger, []byte(w320bAnchored(string(raw))), 0o644); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	errb, code, _ := w320aExec(t, dir, w320aRun{
		npmOut: w320aFixture(t, filepath.Join("baseline", "npm-root.json")), npmRC: "1",
		govulnOut: w320aFixture(t, filepath.Join("baseline", "go-module.json")),
		args:      []string{"--go", "--npm", ".", "--ledger", ledger},
	})
	w320aWant(t, "baseline", errb, code, 0,
		[]string{"surface go:.: audited", "surface npm:.: audited"},
		[]string{"finding:", "ledger-invalid:", "ledger-expired:"})
	findings := 0
	for _, m := range regexp.MustCompile(`audited, (\d+) finding\(s\)`).FindAllStringSubmatch(errb, -1) {
		n, _ := strconv.Atoi(m[1])
		findings += n
	}
	if findings == 0 {
		t.Fatalf("the recorded readings must carry the baseline findings:\n%s", errb)
	}
}
