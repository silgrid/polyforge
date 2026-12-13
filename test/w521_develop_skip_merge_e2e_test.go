// carries: packages/workspace/src/*, apps/pf/src/verbs/config/*
package test

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestSkipConfigurationAcceptsMergeButNotReview(t *testing.T) {
	inst, _ := newV1InstallTaskRepo(t)
	d := newV1Daemon(t, inst)
	d.start()
	env := w113Env{socket: d.sock, config: d.configPath()}
	yaml := filepath.Join(d.workspace, ".polyforge.yaml")
	out, code := w113Pf(t, inst, env, "config", "set", "steps.e2e.review.skip", "true", "--workspace", d.workspace, "--expect-hash", "absent")
	if code == 0 || !strings.Contains(out, "skippable") {
		t.Fatalf("SYMPTOM: pf config set steps.e2e.review.skip true must be refused naming skippable: exit %d, %s", code, out)
	}
	if _, err := os.Stat(yaml); !os.IsNotExist(err) {
		t.Fatalf("a refused skip write must leave the workspace yaml absent: %v", err)
	}
	out, code = w113Pf(t, inst, env, "config", "set", "steps.e2e.merge.skip", "true", "--workspace", d.workspace, "--expect-hash", "absent")
	if code != 0 {
		t.Fatalf("SYMPTOM: pf config set steps.e2e.merge.skip true must be written (develop declares merge skippable): exit %d, %s", code, out)
	}
	if y := v1ReadString(yaml); !regexp.MustCompile(`(?s)e2e:.*merge:.*skip: true`).MatchString(y) {
		t.Fatalf("the workspace yaml must carry steps.e2e.merge.skip: true:\n%s", y)
	}

}
