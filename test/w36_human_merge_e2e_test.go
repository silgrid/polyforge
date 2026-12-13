// carries: packages/workspace/src/*, apps/pf/src/verbs/config/*
package test

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestHumanMergeConfigurationAcceptsMergeButNotReview(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	d := newV1Daemon(t, inst)
	d.start()
	env := w113Env{socket: d.sock, config: d.configPath()}
	yamlPath := filepath.Join(d.workspace, ".polyforge.yaml")
	out, code := w113Pf(t, inst, env, "config", "set", "steps.e2e.review.by", "human", "--workspace", d.workspace, "--expect-hash", "absent")
	if code == 0 || !strings.Contains(out, "human_mergeable") {
		t.Fatalf("SYMPTOM: pf config set steps.e2e.review.by human must be refused naming the lane key: exit %d, %s", code, out)
	}
	if _, err := os.Stat(yamlPath); !os.IsNotExist(err) {
		t.Fatalf("a refused by write must leave the workspace yaml absent: %v", err)
	}
	out, code = w113Pf(t, inst, env, "config", "set", "steps.e2e.merge.by", "human", "--workspace", d.workspace, "--expect-hash", "absent")
	if code != 0 {
		t.Fatalf("SYMPTOM: pf config set steps.e2e.merge.by human must be written (develop declares merge human_mergeable): exit %d, %s", code, out)
	}
	if y := v1ReadString(yamlPath); !regexp.MustCompile(`(?s)e2e:.*merge:.*by: human`).MatchString(y) {
		t.Fatalf("the workspace yaml must carry steps.e2e.merge.by: human:\n%s", y)
	}

}
