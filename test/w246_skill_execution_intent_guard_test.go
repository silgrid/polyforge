package test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestRoutingSkillFrontmatterParses(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(v1Root(t), "skills", "polyforge", "SKILL.md"))
	if err != nil {
		t.Fatal(err)
	}
	head, _, ok := strings.Cut(strings.TrimPrefix(string(raw), "---\n"), "\n---\n")
	var fm struct {
		Description string `yaml:"description"`
	}
	if err := yaml.Unmarshal([]byte(head), &fm); !ok || err != nil {
		t.Fatalf("the routing skill's frontmatter is no YAML block: %v", err)
	}
	if n := len(fm.Description); n == 0 || n > 1024 {
		t.Fatalf("the routing skill's description is %d bytes, want 1 to 1024", n)
	}
}
