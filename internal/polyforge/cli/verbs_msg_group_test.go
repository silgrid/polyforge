package cli

// verbs_msg_group_test.go: the group verbs of `pf msg` (polyforge#288) —
// `send --conversation`, `members`, `group create|add|leave|delete` —
// their wire requests, human renders and --json passthrough, the local
// refusals that send nothing, and the step guard.

import (
	"io"
	"net/http"
	"strings"
	"testing"
)

const groupRow = `{"id":"conv_g","kind":"group","name":"core team","created_by":"u_1",` +
	`"members":["u_1","u_2","u_3"],"member_names":{"u_1":"Alice","u_2":"Bob","u_3":""},` +
	`"created_at":"2026-11-30T00:00:00Z","last_seq":9,"unread":2}`

func msgGroupAihub(t *testing.T, rec *reqRecorder) string {
	t.Helper()
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/messages":
			io.WriteString(w, `{"id":"msg_9","seq":9,"conversation_id":"conv_g","sender_id":"u_1","text":"hi","created_at":"2026-11-30T00:00:00Z"}`)
		case r.Method == http.MethodDelete,
			r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/leave"):
			io.WriteString(w, `{"ok":true}`)
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/conversations":
			io.WriteString(w, `{"conversations":[{"id":"conv_d","kind":"direct","members":["u_1","u_2"],"member_names":{"u_1":"Alice","u_2":"Bob"},"created_at":"t","last_seq":3},`+groupRow+`]}`)
		default:
			io.WriteString(w, groupRow)
		}
	})
	return srv.URL
}

func TestMsgSendToAConversation(t *testing.T) {
	rec := &reqRecorder{}
	env := map[string]string{"PF_SERVER": msgGroupAihub(t, rec), "PF_API_KEY": "k_msg"}
	code, stdout, stderr := runPf(t, env, "msg", "send", "--conversation", "conv_g", "--text", "hi")
	if code != 0 || strings.TrimSpace(stdout) != "sent msg_9 to conversation conv_g" {
		t.Fatalf("send --conversation: exit %d %q %s", code, stdout, stderr)
	}
	req := rec.last()
	if req.Method != "POST" || req.Path != "/api/v1/messages" ||
		!strings.Contains(req.Body, `"conversation_id":"conv_g"`) || strings.Contains(req.Body, `"to"`) {
		t.Fatalf("send --conversation request: %s %s %s", req.Method, req.Path, req.Body)
	}
	if code, stdout, _ := runPf(t, env, "--json", "msg", "send", "--conversation", "conv_g", "--text", "hi"); code != 0 ||
		!strings.Contains(stdout, `"conversation_id":"conv_g"`) {
		t.Fatalf("send --conversation --json: exit %d %s", code, stdout)
	}
	// The direct form's request keeps its old shape (no conversation_id).
	if code, _, stderr := runPf(t, env, "msg", "send", "--to", "u_2", "--text", "hi"); code != 0 ||
		strings.Contains(rec.last().Body, "conversation_id") || !strings.Contains(rec.last().Body, `"to":"u_2"`) {
		t.Fatalf("send --to: exit %d %s body %s", code, stderr, rec.last().Body)
	}
	before := len(rec.all())
	for _, args := range [][]string{
		{"msg", "send", "--to", "u_2", "--conversation", "conv_g", "--text", "hi"},
		{"msg", "send", "--text", "hi"},
		{"msg", "send", "--conversation", "conv_g"},
	} {
		if code, _, stderr := runPf(t, env, args...); code == 0 || !strings.Contains(stderr, "msg send:") {
			t.Fatalf("%v: exit %d %s, want a local refusal", args, code, stderr)
		}
	}
	if n := len(rec.all()); n != before {
		t.Fatalf("a refused send reached aihub")
	}
}

func TestMsgGroupVerbs(t *testing.T) {
	rec := &reqRecorder{}
	env := map[string]string{"PF_SERVER": msgGroupAihub(t, rec), "PF_API_KEY": "k_msg"}

	code, stdout, stderr := runPf(t, env, "msg", "group", "create", "--name", "core team", "--member", "u_2", "--member", "u_3")
	if code != 0 || strings.TrimSpace(stdout) != `created group conv_g "core team" with 3 member(s)` {
		t.Fatalf("group create: exit %d %q %s", code, stdout, stderr)
	}
	if req := rec.last(); req.Method != "POST" || req.Path != "/api/v1/conversations" ||
		req.Body != `{"name":"core team","members":["u_2","u_3"]}` {
		t.Fatalf("group create request: %s %s %s", req.Method, req.Path, req.Body)
	}
	if code, stdout, _ = runPf(t, env, "--json", "msg", "group", "create", "--name", "core team", "--member", "u_2"); code != 0 ||
		strings.TrimSpace(stdout) != groupRow {
		t.Fatalf("group create --json passthrough: exit %d %s", code, stdout)
	}

	code, stdout, stderr = runPf(t, env, "msg", "group", "add", "conv_g", "--member", "u_4", "--member", "u_5")
	if code != 0 || strings.TrimSpace(stdout) != "group conv_g now has 3 member(s)" {
		t.Fatalf("group add: exit %d %q %s", code, stdout, stderr)
	}
	if req := rec.last(); req.Method != "POST" || req.Path != "/api/v1/conversations/conv_g/members" ||
		req.Body != `{"members":["u_4","u_5"]}` {
		t.Fatalf("group add request: %s %s %s", req.Method, req.Path, req.Body)
	}
	if code, stdout, _ = runPf(t, env, "--json", "msg", "group", "add", "conv_g", "--member", "u_4"); code != 0 ||
		strings.TrimSpace(stdout) != groupRow {
		t.Fatalf("group add --json passthrough: exit %d %s", code, stdout)
	}

	code, stdout, stderr = runPf(t, env, "msg", "group", "leave", "conv_g")
	if code != 0 || strings.TrimSpace(stdout) != "left group conv_g" {
		t.Fatalf("group leave: exit %d %q %s", code, stdout, stderr)
	}
	if req := rec.last(); req.Method != "POST" || req.Path != "/api/v1/conversations/conv_g/leave" || req.Body != "" {
		t.Fatalf("group leave request: %s %s %q", req.Method, req.Path, req.Body)
	}
	if code, stdout, _ = runPf(t, env, "--json", "msg", "group", "leave", "conv_g"); code != 0 || strings.TrimSpace(stdout) != `{"ok":true}` {
		t.Fatalf("group leave --json: exit %d %s", code, stdout)
	}

	code, stdout, stderr = runPf(t, env, "msg", "group", "delete", "conv_g")
	if code != 0 || strings.TrimSpace(stdout) != "deleted group conv_g" {
		t.Fatalf("group delete: exit %d %q %s", code, stdout, stderr)
	}
	if req := rec.last(); req.Method != "DELETE" || req.Path != "/api/v1/conversations/conv_g" || req.Body != "" {
		t.Fatalf("group delete request: %s %s %q", req.Method, req.Path, req.Body)
	}
	if code, stdout, _ = runPf(t, env, "--json", "msg", "group", "delete", "conv_g"); code != 0 || strings.TrimSpace(stdout) != `{"ok":true}` {
		t.Fatalf("group delete --json: exit %d %s", code, stdout)
	}

	code, stdout, stderr = runPf(t, env, "msg", "members", "conv_g")
	want := "conv_g group \"core team\": 3 member(s)\n  u_1  Alice  (creator)\n  u_2  Bob\n  u_3  \n"
	if code != 0 || stdout != want {
		t.Fatalf("members: exit %d %q %s, want %q", code, stdout, stderr, want)
	}
	if req := rec.last(); req.Method != "GET" || req.Path != "/api/v1/conversations/conv_g" {
		t.Fatalf("members request: %s %s", req.Method, req.Path)
	}
	if code, stdout, _ = runPf(t, env, "--json", "msg", "members", "conv_g"); code != 0 || strings.TrimSpace(stdout) != groupRow {
		t.Fatalf("members --json passthrough: exit %d %s", code, stdout)
	}

	// The list tells a group from a direct row by kind and shows its name.
	code, stdout, stderr = runPf(t, env, "msg", "list")
	if code != 0 || !strings.Contains(stdout, `conv_g               group  last=9 unread=2 members=[u_1 u_2 u_3] name="core team"`) ||
		!strings.Contains(stdout, "conv_d               direct last=3 unread=0 members=[u_1 u_2]\n") {
		t.Fatalf("list: exit %d %q %s", code, stdout, stderr)
	}

	before := len(rec.all())
	for _, args := range [][]string{
		{"msg", "group"},
		{"msg", "group", "rename", "conv_g"},
		{"msg", "group", "create", "--name", "x"},
		{"msg", "group", "create", "--member", "u_2"},
		{"msg", "group", "delete"},
		{"msg", "group", "delete", "conv_g", "conv_h"},
		{"msg", "group", "add", "conv_g"},
		{"msg", "group", "add", "--member", "u_2"},
		{"msg", "group", "add", "conv_g", "conv_h", "--member", "u_2"},
		{"msg", "group", "leave"},
		{"msg", "group", "leave", "conv_g", "conv_h"},
		{"msg", "members"},
		{"msg", "members", "conv_g", "conv_h"},
	} {
		if code, _, stderr := runPf(t, env, args...); code == 0 || stderr == "" {
			t.Fatalf("%v: exit %d, want a local refusal", args, code)
		}
	}
	if n := len(rec.all()); n != before {
		t.Fatalf("a refused group verb reached aihub")
	}
}

func TestMsgGroupVerbsAreRefusedInsideAStep(t *testing.T) {
	arec := &reqRecorder{}
	srv := newFakeAihub(t, arec, func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, `{}`) })
	env := map[string]string{
		"PF_SERVER": srv.URL, "PF_API_KEY": "k_should_never_leave",
		"PF_WI_ID": "wi_st", "PF_DAEMON_ID": "m-test", "PF_DAEMON_SOCKET": "/nonexistent.sock",
	}
	for _, args := range [][]string{
		{"msg", "send", "--conversation", "conv_g", "--text", "hi"},
		{"msg", "members", "conv_g"},
		{"msg", "group", "create", "--name", "x", "--member", "u_2"},
		{"msg", "group", "add", "conv_g", "--member", "u_2"},
		{"msg", "group", "leave", "conv_g"},
		{"msg", "group", "delete", "conv_g"},
	} {
		// the refusal is the step guard's own DAEMON-403, not the absent
		// socket's dial error (a lifted guard would still fail to dial)
		if code, _, stderr := runPf(t, env, args...); code != 1 || !strings.Contains(stderr, "DAEMON-403") {
			t.Fatalf("%v must be refused inside a step with DAEMON-403: exit %d %q", args, code, stderr)
		}
	}
	if n := len(arec.all()); n != 0 {
		t.Fatalf("a step process reached aihub %d time(s)", n)
	}
}
