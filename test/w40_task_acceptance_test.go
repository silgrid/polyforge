package test

import (
	"strings"
	"testing"
	"time"
)

// Keep the hub and station isolated per task test.
type w40Rig struct {
	inst *v1Install
	d    *v1Daemon
}

func w40Start(t *testing.T) *w40Rig {
	t.Helper()
	inst := newV1Install(t)
	d := newV1Daemon(t, inst)
	d.start()
	return &w40Rig{inst: inst, d: d}
}

func TestOpsStatusCarriesTasksSummary(t *testing.T) {
	r := w40Start(t)

	raw, err := engineStatusRaw(r.d.sock, 120*time.Second)
	if err != nil {
		t.Fatalf("GET /status: %v", err)
	}
	if !strings.Contains(string(raw), `"tasks"`) {
		t.Fatalf("GET /status must carry a tasks summary; body: %s", raw)
	}

	out := r.d.pf(t, "watch", "--host")
	if !strings.Contains(strings.ToLower(out), "task") {
		t.Fatalf("`pf watch --host` must carry a tasks summary line; output:\n%s", out)
	}
}
