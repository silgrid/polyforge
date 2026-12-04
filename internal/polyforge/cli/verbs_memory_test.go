package cli

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

// Canned memory faces for `pf memory show`: the default JSON metadata
// (memory.Entry — no content, per the owner-verified v1 server) and the
// ?format=content body as text/markdown. Non-canonical key order and an
// unknown field in the metadata — --json must hand those bytes through
// verbatim plus one CLI-added "content" member.
const memoryMetaCanned = `{"updated_at":"2026-10-02T00:00:00Z","id":"mem_1","type":"experience.debug",` +
	`"title":"the title","visibility":"project","content_len":21,"future_field":true}`
const memoryBodyCanned = "# heading\n\nbody text\n"

// newFakeMemoryHub serves the two memory faces for id mem_1 (and MEM-404
// for any other id).
func memHub(t *testing.T, rec *reqRecorder) string {
	t.Helper()
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("format") == "content" {
			if r.URL.Path == "/api/v1/memories/mem_1" {
				w.Header().Set("Content-Type", "text/markdown")
				_, _ = w.Write([]byte(memoryBodyCanned))
				return
			}
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"code":"MEM-404","detail":"no such memory"}`))
			return
		}
		if r.URL.Path == "/api/v1/memories/mem_1" {
			_, _ = w.Write([]byte(memoryMetaCanned))
			return
		}
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(`{"code":"MEM-404","detail":"no such memory"}`))
	})
	return srv.URL
}

// TestVerbMemoryShowRequestShape pins the two-request wire shape: the
// metadata GET first, the ?format=content body GET second, both with the
// bearer key. There is no --project flag — the id is the only argument.
func TestVerbMemoryShowRequestShape(t *testing.T) {
	var rec reqRecorder
	srv := memHub(t, &rec)
	code, stdout, stderr := runPf(t, map[string]string{
		"PF_SERVER": srv, "PF_API_KEY": "k_cli",
	}, "memory", "show", "mem_1")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	reqs := rec.all()
	if len(reqs) != 2 {
		t.Fatalf("want 2 requests (metadata + content), got %d", len(reqs))
	}
	if reqs[0].Method != "GET" || reqs[0].Path != "/api/v1/memories/mem_1" {
		t.Errorf("metadata request = %s %s", reqs[0].Method, reqs[0].Path)
	}
	if reqs[1].Method != "GET" || reqs[1].Path != "/api/v1/memories/mem_1?format=content" {
		t.Errorf("content request = %s %s", reqs[1].Method, reqs[1].Path)
	}
	for i, want := range []string{"Bearer k_cli", "Bearer k_cli"} {
		if reqs[i].Header.Get("Authorization") != want {
			t.Errorf("request %d auth = %q", i, reqs[i].Header.Get("Authorization"))
		}
	}
	// Human mode: metadata header (id, type, title, visibility, updated,
	// content_len), blank line, then the body; no truncation line under
	// the default cap.
	for _, want := range []string{
		"id: mem_1", "type: experience.debug", "title: the title",
		"visibility: project", "updated: 2026-10-02T00:00:00Z",
		"content_len: 21", "\n# heading\n\nbody text\n",
	} {
		if !strings.Contains(stdout, want) {
			t.Errorf("human output missing %q:\n%s", want, stdout)
		}
	}
	if strings.Contains(stdout, "truncated") {
		t.Errorf("human output carries a truncation line under the default cap:\n%s", stdout)
	}
}

// TestVerbMemoryShowTruncation pins the human-mode byte cap: --max-bytes N
// caps the body at exactly N bytes and the output ends with the exact
// notice (the shown count is the effective cap, <total> the full body
// length); --max-bytes 0 disables the cap entirely.
func TestVerbMemoryShowTruncation(t *testing.T) {
	srv := memHub(t, &reqRecorder{})
	env := map[string]string{"PF_SERVER": srv, "PF_API_KEY": "k_cli"}
	code, stdout, stderr := runPf(t, env, "memory", "show", "mem_1", "--max-bytes", "4")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	want := "[truncated: showed 4 of 21 bytes — use --max-bytes 0 for the full body]\n"
	if !strings.HasSuffix(stdout, want) {
		t.Fatalf("truncation notice:\n got: %q\nwant suffix: %q", stdout, want)
	}
	if !strings.Contains(stdout, "# he\n[truncated") {
		t.Errorf("capped body (4 bytes, notice on its own line) missing:\n%s", stdout)
	}
	if strings.Contains(stdout, memoryBodyCanned) {
		t.Errorf("capped run showed the whole body:\n%s", stdout)
	}
	// --max-bytes 0: unlimited, no truncation line.
	code, stdout, stderr = runPf(t, env, "memory", "show", "mem_1", "--max-bytes", "0")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	if !strings.Contains(stdout, memoryBodyCanned) {
		t.Errorf("--max-bytes 0 dropped body text:\n%s", stdout)
	}
	if strings.Contains(stdout, "truncated") {
		t.Errorf("--max-bytes 0 carries a truncation line:\n%s", stdout)
	}
	// Negative cap: a loud local refusal, no wire contact.
	code, _, stderr = runPf(t, env, "memory", "show", "mem_1", "--max-bytes", "-1")
	if code == 0 {
		t.Fatalf("negative --max-bytes accepted")
	}
	if !strings.Contains(stderr, "memory show: --max-bytes must be >= 0") {
		t.Errorf("negative --max-bytes stderr = %q", stderr)
	}
}

// TestVerbMemoryShowJSON pins the #132 --json shape: the server's
// metadata JSON VERBATIM (byte-for-byte, non-canonical key order kept)
// plus one CLI-added top-level "content" string with the FULL body —
// never truncated regardless of --max-bytes.
func TestVerbMemoryShowJSON(t *testing.T) {
	srv := memHub(t, &reqRecorder{})
	env := map[string]string{"PF_SERVER": srv, "PF_API_KEY": "k_cli"}
	code, stdout, stderr := runPf(t, env, "--json", "memory", "show", "mem_1", "--max-bytes", "4")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	want := memoryMetaCanned[:len(memoryMetaCanned)-1] + `,"content":` +
		jsonEscape(t, memoryBodyCanned) + "}\n"
	if stdout != want {
		t.Fatalf("--json output not metadata-verbatim + content:\n got: %s\nwant: %s", stdout, want)
	}
	// The added field is a top-level string member of one JSON object.
	var doc map[string]json.RawMessage
	if err := json.Unmarshal([]byte(stdout), &doc); err != nil {
		t.Fatalf("--json output is not one JSON object: %v", err)
	}
	var content string
	if err := json.Unmarshal(doc["content"], &content); err != nil {
		t.Fatalf("content field: %v", err)
	}
	if content != memoryBodyCanned {
		t.Fatalf("--json content truncated despite --max-bytes 4: %q", content)
	}
}

// TestVerbMemoryShow404 pins the invisible/unknown-id semantics: the
// server's 404 surfaces as the typed CLI error with exit 1, and the body
// request is never sent (metadata fails first — no probing leak).
func TestVerbMemoryShow404(t *testing.T) {
	var rec reqRecorder
	srv := memHub(t, &rec)
	env := map[string]string{"PF_SERVER": srv, "PF_API_KEY": "k_cli"}
	code, _, stderr := runPf(t, env, "memory", "show", "ghost")
	if code != 1 {
		t.Fatalf("404 exit = %d, want 1", code)
	}
	if !strings.Contains(stderr, "MEM-404") {
		t.Errorf("404 stderr missing the typed code: %q", stderr)
	}
	if n := len(rec.all()); n != 1 {
		t.Fatalf("404 made %d requests, want exactly 1 (metadata only — no probing)", n)
	}
}

// TestVerbMemoryShowLocalValidation pins the local refusals: no id, an
// unknown action, and --project (there is deliberately no such flag —
// ids are globally unique) all fail before any wire contact. All three
// are client-class failures: exit 1 (the same family as the other
// verbs' local validation; only top-level parse errors exit 2).
func TestVerbMemoryShowLocalValidation(t *testing.T) {
	var rec reqRecorder
	srv := memHub(t, &rec)
	env := map[string]string{"PF_SERVER": srv, "PF_API_KEY": "k_cli"}
	if code, _, stderr := runPf(t, env, "memory", "show"); code != 1 ||
		!strings.Contains(stderr, "expected exactly one memory id") {
		t.Errorf("missing id: code=%d stderr=%q, want 1 + guidance", code, stderr)
	}
	if code, _, stderr := runPf(t, env, "memory", "bogus", "mem_1"); code != 1 ||
		!strings.Contains(stderr, "unknown action") {
		t.Errorf("unknown action: code=%d stderr=%q, want 1", code, stderr)
	}
	if code, _, stderr := runPf(t, env, "memory", "show", "mem_1", "--project", "p"); code != 1 ||
		!strings.Contains(stderr, "project") {
		t.Errorf("--project accepted: code=%d stderr=%q, want 1 (no such flag)", code, stderr)
	}
	if n := len(rec.all()); n != 0 {
		t.Fatalf("local refusals made %d requests, want 0", n)
	}
}

// jsonEscape marshals s as one JSON string (the same spelling the
// merge writes into the --json document).
func jsonEscape(t *testing.T, s string) string {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	return string(b)
}

// TestW107ShowWriterLines (polyforge#119 AC2): the memory-show header
// carries the author and the writer. author: the server's display name,
// falling back to the stable owner id when it names none (a pre-#107
// aihub), "-" when neither rides; writer: the writer kind with its
// VALUED details rendered k=v (sorted keys) — a detail whose value is
// null or the empty string is not listed at all (Q2: 有值的细节), and a
// detail object with no valued key renders the kind alone — "-" on a
// row written before the writer columns existed.
func TestW107ShowWriterLines(t *testing.T) {
	const stepRow = `{"id":"mem_w1","type":"experience.wrap","title":"proj#1: did it",` +
		`"owner_user_id":"usr_1","owner_display_name":"Ada Lovelace",` +
		`"writer_kind":"step","writer_details":{"work_item":"wi_9","step":"build","attempt":1,"model":"pi:glm-5.3"},` +
		`"visibility":"project","content_len":4,"updated_at":"2026-11-18T00:00:00Z"}`
	const sparseRow = `{"id":"mem_w4","type":"experience.wrap","title":"proj#2: sparse",` +
		`"owner_user_id":"usr_4","owner_display_name":"Grace",` +
		`"writer_kind":"step","writer_details":{"work_item":"wi_9","step":"build","attempt":2,"model":"","note":null},` +
		`"visibility":"project","content_len":4,"updated_at":"2026-11-18T00:00:00Z"}`
	const sessionRow = `{"id":"mem_w2","type":"fact.note","owner_user_id":"usr_2",` +
		`"owner_display_name":"","writer_kind":"session",` +
		`"writer_details":{"machine":"m-e2e","cell":"default"},` +
		`"visibility":"project","content_len":4,"updated_at":"2026-11-18T00:00:00Z"}`
	const oldRow = `{"id":"mem_w3","type":"fact.note","title":"old","visibility":"private",` +
		`"content_len":4,"updated_at":"2026-10-01T00:00:00Z"}`
	var rec reqRecorder
	srv := newFakeAihub(t, &rec, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("format") == "content" {
			io.WriteString(w, "body")
			return
		}
		switch r.URL.Path {
		case "/api/v1/memories/mem_w1":
			io.WriteString(w, stepRow)
		case "/api/v1/memories/mem_w2":
			io.WriteString(w, sessionRow)
		case "/api/v1/memories/mem_w3":
			io.WriteString(w, oldRow)
		case "/api/v1/memories/mem_w4":
			io.WriteString(w, sparseRow)
		default:
			w.WriteHeader(http.StatusNotFound)
			io.WriteString(w, `{"code":"MEM-404","detail":"no such memory"}`)
		}
	})
	env := map[string]string{"PF_SERVER": srv.URL, "PF_API_KEY": "k_cli"}
	code, stdout, stderr := runPf(t, env, "memory", "show", "mem_w1")
	if code != 0 {
		t.Fatalf("step-written row: code=%d stderr=%s", code, stderr)
	}
	for _, want := range []string{
		"author: Ada Lovelace",
		"writer: step (attempt=1, model=pi:glm-5.3, step=build, work_item=wi_9)",
	} {
		if !strings.Contains(stdout, want+"\n") {
			t.Errorf("step-written row missing %q:\n%s", want, stdout)
		}
	}
	code, stdout, stderr = runPf(t, env, "memory", "show", "mem_w2")
	if code != 0 {
		t.Fatalf("session-written row: code=%d stderr=%s", code, stderr)
	}
	for _, want := range []string{
		"author: usr_2",
		"writer: session (cell=default, machine=m-e2e)",
	} {
		if !strings.Contains(stdout, want+"\n") {
			t.Errorf("session-written row missing %q:\n%s", want, stdout)
		}
	}
	code, stdout, stderr = runPf(t, env, "memory", "show", "mem_w3")
	if code != 0 {
		t.Fatalf("pre-writer row: code=%d stderr=%s", code, stderr)
	}
	for _, want := range []string{"author: -", "writer: -"} {
		if !strings.Contains(stdout, want+"\n") {
			t.Errorf("pre-writer row missing %q:\n%s", want, stdout)
		}
	}
	// Q2 (r1#2): only VALUED details are listed — the empty-string model
	// (Q4's nullable shape) and a null detail are not printed at all.
	code, stdout, stderr = runPf(t, env, "memory", "show", "mem_w4")
	if code != 0 {
		t.Fatalf("sparse-details row: code=%d stderr=%s", code, stderr)
	}
	if want := "writer: step (attempt=2, step=build, work_item=wi_9)\n"; !strings.Contains(stdout, want) {
		t.Errorf("sparse-details row missing %q:\n%s", want, stdout)
	}
	if strings.Contains(stdout, "model=") || strings.Contains(stdout, "note=") {
		t.Errorf("unvalued details must not be listed:\n%s", stdout)
	}
}

// redactHub is a fake aihub for `pf memory redact`: mem_1 redacts, mem_gone
// answers MEM-404 (unknown, invisible or already redacted — the server
// does not tell them apart), mem_other MEM-403 (not the owner), mem_down a
// 5xx; any other request is a 418 the tests never expect.
func redactHub(t *testing.T, rec *reqRecorder) string {
	t.Helper()
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusTeapot)
			return
		}
		switch r.URL.Path {
		case "/api/v1/memories/mem_1/redact":
			_, _ = io.WriteString(w, `{"id":"mem_1","status":"redacted"}`)
		case "/api/v1/memories/mem_gone/redact":
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"code":"MEM-404","detail":"memory mem_gone"}`)
		case "/api/v1/memories/mem_other/redact":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"code":"MEM-403","detail":"only the owner (or admin) can redact"}`)
		case "/api/v1/memories/mem_down/redact":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"code":"DAEMON-503","detail":"Cell \"default\": its AIHub is unreachable"}`)
		default:
			w.WriteHeader(http.StatusTeapot)
		}
	})
	return srv.URL
}

// TestVerbMemoryRedactRequestShape (MIG-G2): `pf memory redact <id>` is one
// POST /api/v1/memories/{id}/redact with no body, through the daemon's
// /aihub proxy (the fake front adds the Cell credential); human mode
// answers `redacted <id>`, --json the server body verbatim.
func TestVerbMemoryRedactRequestShape(t *testing.T) {
	var rec reqRecorder
	env := map[string]string{"PF_SERVER": redactHub(t, &rec), "PF_API_KEY": "k_cli"}
	code, stdout, stderr := runPf(t, env, "memory", "redact", "mem_1")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	reqs := rec.all()
	if len(reqs) != 1 {
		t.Fatalf("want exactly 1 request, got %d: %+v", len(reqs), reqs)
	}
	if reqs[0].Method != "POST" || reqs[0].Path != "/api/v1/memories/mem_1/redact" {
		t.Errorf("request = %s %s", reqs[0].Method, reqs[0].Path)
	}
	if reqs[0].Body != "" {
		t.Errorf("redact carries a body: %q", reqs[0].Body)
	}
	if reqs[0].Header.Get("Authorization") != "Bearer k_cli" {
		t.Errorf("auth = %q (the Cell credential rides the proxy)", reqs[0].Header.Get("Authorization"))
	}
	if stdout != "redacted mem_1\n" {
		t.Errorf("human stdout = %q, want %q", stdout, "redacted mem_1\n")
	}
	code, stdout, stderr = runPf(t, env, "--json", "memory", "redact", "mem_1")
	if code != 0 {
		t.Fatalf("--json: code=%d stderr=%s", code, stderr)
	}
	if strings.TrimSpace(stdout) != `{"id":"mem_1","status":"redacted"}` {
		t.Errorf("--json stdout = %q, want the server body verbatim", stdout)
	}
}

// TestVerbMemoryRedactFailures pins the typed failures and their exit
// codes: MEM-404 and MEM-403 are client-class (1), a 5xx is server-class
// (2); --json puts the typed envelope on stderr and nothing on stdout.
func TestVerbMemoryRedactFailures(t *testing.T) {
	env := map[string]string{"PF_SERVER": redactHub(t, &reqRecorder{}), "PF_API_KEY": "k_cli"}
	for _, tc := range []struct {
		id   string
		exit int
		code string
	}{
		{"mem_gone", 1, "MEM-404"},
		{"mem_other", 1, "MEM-403"},
		{"mem_down", 2, "DAEMON-503"},
	} {
		code, stdout, stderr := runPf(t, env, "memory", "redact", tc.id)
		if code != tc.exit || !strings.Contains(stderr, "pf: "+tc.code+": ") {
			t.Errorf("%s: code=%d stderr=%q, want exit %d and %s", tc.id, code, stderr, tc.exit, tc.code)
		}
		if stdout != "" {
			t.Errorf("%s: a failure printed stdout %q", tc.id, stdout)
		}
		code, stdout, stderr = runPf(t, env, "--json", "memory", "redact", tc.id)
		var typed struct {
			Code string `json:"code"`
		}
		if code != tc.exit || json.Unmarshal([]byte(stderr), &typed) != nil || typed.Code != tc.code || stdout != "" {
			t.Errorf("%s --json: code=%d stdout=%q stderr=%q, want exit %d and a %s envelope on stderr", tc.id, code, stdout, stderr, tc.exit, tc.code)
		}
	}
}

// TestVerbMemoryRedactLocalValidation: a missing id, two ids and any flag
// are local refusals (exit 1) — nothing reaches the proxy.
func TestVerbMemoryRedactLocalValidation(t *testing.T) {
	var rec reqRecorder
	env := map[string]string{"PF_SERVER": redactHub(t, &rec), "PF_API_KEY": "k_cli"}
	for _, argv := range [][]string{
		{"memory", "redact"},
		{"memory", "redact", "mem_1", "mem_2"},
		{"memory", "redact", "mem_1", "--project", "p"},
	} {
		if code, _, stderr := runPf(t, env, argv...); code != 1 ||
			!strings.Contains(stderr, "memory redact: expected exactly one memory id") {
			t.Errorf("%v: code=%d stderr=%q, want 1 + guidance", argv, code, stderr)
		}
	}
	if code, _, stderr := runPf(t, env, "memory", "redact", "--project", "p", "mem_1"); code != 1 ||
		!strings.Contains(stderr, "flag provided but not defined: -project") {
		t.Errorf("--project accepted: code=%d stderr=%q, want 1 (no such flag)", code, stderr)
	}
	if n := len(rec.all()); n != 0 {
		t.Fatalf("local refusals made %d requests, want 0", n)
	}
}

// TestVerbMemoryRedactUnreachableByAgents: a step agent and a task agent
// cannot redact. The step refusal is the whole `pf memory` verb
// (stepRefusal); the task guard admits `memory` for `show` only, so
// `redact` refuses DAEMON-403 inside the verb — before any daemon or aihub
// request — while a task's `memory show` still reads through /task/memories.
func TestVerbMemoryRedactUnreachableByAgents(t *testing.T) {
	senv, _, sarec := stepEnv(t)
	if code, _, stderr := runPf(t, senv, "memory", "redact", "mem_1"); code != 1 ||
		!strings.Contains(stderr, "DAEMON-403") || !strings.Contains(stderr, "refused inside a workflow step") {
		t.Fatalf("step: code=%d stderr=%q", code, stderr)
	}
	if n := len(sarec.all()); n != 0 {
		t.Fatalf("a step's redact reached aihub %d time(s)", n)
	}
	drec := &reqRecorder{}
	sock := newFakeDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		drec.record(r)
		_, _ = io.WriteString(w, `{"meta":`+memoryMetaCanned+`,"content":"b"}`)
	}))
	tenv := map[string]string{"PF_DAEMON_SOCKET": sock, "PF_TASK_ID": "task_0123456789abcdef", "PF_DAEMON_ID": "d"}
	code, _, stderr := runPf(t, tenv, "memory", "redact", "mem_1")
	if code != 1 || !strings.Contains(stderr, "DAEMON-403") || !strings.Contains(stderr, "refused inside a task agent") {
		t.Fatalf("task: code=%d stderr=%q", code, stderr)
	}
	if n := len(drec.all()); n != 0 {
		t.Fatalf("a task's redact reached the daemon %d time(s): %+v", n, drec.all())
	}
	if code, _, stderr := runPf(t, tenv, "memory", "show", "mem_1"); code != 0 ||
		!strings.HasPrefix(drec.last().Path, "/task/memories/mem_1") {
		t.Fatalf("task memory show: code=%d stderr=%q last=%+v", code, stderr, drec.last())
	}
	if !taskAllowed["memory"] || len(taskAllowed) != 4 {
		t.Fatalf("taskAllowed changed: %v (MIG-G2 keeps it as is)", taskAllowed)
	}
}

// rememberHub answers every memory create with a canned entry.
func rememberHub(t *testing.T, rec *reqRecorder, status int, body string) map[string]string {
	t.Helper()
	srv := newFakeAihub(t, rec, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	})
	env := withMappingConfig(t)
	env["PF_SERVER"] = srv.URL
	env["PF_API_KEY"] = "k_cli"
	return env
}

const rememberCanned = `{"id":"mem_new","type":"fact.note","visibility":"project","related":["mem_a","mem_b"]}`

// TestVerbRememberIdempotencyKeyAndRelated (MIG-G2): --idempotency-key K
// rides as "idempotency_key":"K" and --related a,b as "related":["a","b"];
// without the flags (or with empty values) neither key is on the wire.
func TestVerbRememberIdempotencyKeyAndRelated(t *testing.T) {
	var rec reqRecorder
	env := rememberHub(t, &rec, http.StatusCreated, rememberCanned)
	code, stdout, stderr := runPf(t, env, "remember", "--project", "polyforge", "--type", "fact.note",
		"--idempotency-key", "v02:abcd1234:1:mem_old", "--related", "mem_a,mem_b", "the body")
	if code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal([]byte(rec.last().Body), &body); err != nil {
		t.Fatalf("body: %v %q", err, rec.last().Body)
	}
	if string(body["idempotency_key"]) != `"v02:abcd1234:1:mem_old"` {
		t.Errorf("idempotency_key = %s", body["idempotency_key"])
	}
	if string(body["related"]) != `["mem_a","mem_b"]` {
		t.Errorf("related = %s", body["related"])
	}
	if stdout != "stored mem_new (type fact.note, visibility project)\n" {
		t.Errorf("stdout = %q", stdout)
	}
	for _, argv := range [][]string{
		{"remember", "--project", "polyforge", "--type", "fact.note", "plain"},
		{"remember", "--project", "polyforge", "--type", "fact.note", "--idempotency-key", "", "--related", "", "plain"},
	} {
		if code, _, stderr := runPf(t, env, argv...); code != 0 {
			t.Fatalf("%v: code=%d stderr=%s", argv, code, stderr)
		}
		var plain map[string]json.RawMessage
		_ = json.Unmarshal([]byte(rec.last().Body), &plain)
		if _, has := plain["idempotency_key"]; has {
			t.Errorf("%v: idempotency_key on the wire: %s", argv, rec.last().Body)
		}
		if _, has := plain["related"]; has {
			t.Errorf("%v: related on the wire: %s", argv, rec.last().Body)
		}
	}
	code, stdout, _ = runPf(t, env, "--json", "remember", "--project", "polyforge", "--type", "fact.note",
		"--idempotency-key", "k", "x")
	if code != 0 || strings.TrimSpace(stdout) != rememberCanned {
		t.Errorf("--json: code=%d stdout=%q, want the server body verbatim", code, stdout)
	}
}

// TestVerbRememberRelatedLocalValidation: every --related element must be
// a memory id (mem_…, no blank element, no whitespace — "mem_a ,mem_b"
// once stored "mem_a ", REVIEW-G) — the server stores
// related ids unchecked, so a typo is refused here, exit 1, nothing sent.
func TestVerbRememberRelatedLocalValidation(t *testing.T) {
	var rec reqRecorder
	env := rememberHub(t, &rec, http.StatusCreated, rememberCanned)
	for _, rel := range []string{"mem_a,,mem_b", "wi_1", "mem_a, mem_b", "mem_a,",
		"mem_a ,mem_b", "mem_a\t", "mem_a b", "mem_a\n"} {
		code, _, stderr := runPf(t, env, "remember", "--project", "polyforge", "--type", "fact.note",
			"--related", rel, "body")
		if code != 1 || !strings.Contains(stderr, "remember: --related takes comma-separated memory ids") {
			t.Errorf("--related %q: code=%d stderr=%q, want a local refusal", rel, code, stderr)
		}
	}
	if n := len(rec.all()); n != 0 {
		t.Fatalf("local refusals made %d requests, want 0", n)
	}
}

// TestVerbRememberIdempotencyFailures: the server's replay refusals
// surface as the typed error, exit 1 — a key another owner or project
// holds (MEM-409, extra.reason IDEMPOTENCY_KEY_REUSED, carried on the
// --json envelope) and a key whose memory was redacted (MEM-404).
func TestVerbRememberIdempotencyFailures(t *testing.T) {
	env := rememberHub(t, &reqRecorder{}, http.StatusConflict,
		`{"code":"MEM-409","detail":"idempotency_key belongs to another owner or project","extra":{"reason":"IDEMPOTENCY_KEY_REUSED"}}`)
	code, stdout, stderr := runPf(t, env, "--json", "remember", "--project", "polyforge", "--type", "fact.note",
		"--idempotency-key", "k", "x")
	if code != 1 || stdout != "" || !strings.Contains(stderr, `"code":"MEM-409"`) || !strings.Contains(stderr, `"reason":"IDEMPOTENCY_KEY_REUSED"`) {
		t.Errorf("MEM-409: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
	env = rememberHub(t, &reqRecorder{}, http.StatusNotFound, `{"code":"MEM-404","detail":"memory mem_old"}`)
	if code, _, stderr := runPf(t, env, "remember", "--project", "polyforge", "--type", "fact.note",
		"--idempotency-key", "k", "x"); code != 1 || !strings.Contains(stderr, "pf: MEM-404: memory mem_old") {
		t.Errorf("MEM-404: code=%d stderr=%q", code, stderr)
	}
}

// TestVerbRememberNewFlagsStayRefusedToAgents: the new flags open no path
// for an agent — `pf remember` stays refused inside a task (taskAllowed is
// unchanged) and inside a step.
func TestVerbRememberNewFlagsStayRefusedToAgents(t *testing.T) {
	argv := []string{"remember", "--project", "polyforge", "--type", "fact.note",
		"--idempotency-key", "k", "--related", "mem_a", "x"}
	senv, _, sarec := stepEnv(t)
	if code, _, stderr := runPf(t, senv, argv...); code != 1 || !strings.Contains(stderr, "refused inside a workflow step") {
		t.Fatalf("step: code=%d stderr=%q", code, stderr)
	}
	if n := len(sarec.all()); n != 0 {
		t.Fatalf("a step's remember reached aihub %d time(s)", n)
	}
	drec := &reqRecorder{}
	sock := newFakeDaemon(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { drec.record(r) }))
	tenv := map[string]string{"PF_DAEMON_SOCKET": sock, "PF_TASK_ID": "task_0123456789abcdef", "PF_DAEMON_ID": "d"}
	if code, _, stderr := runPf(t, tenv, argv...); code != 1 || !strings.Contains(stderr, "refused inside a task agent") {
		t.Fatalf("task: code=%d stderr=%q", code, stderr)
	}
	if n := len(drec.all()); n != 0 {
		t.Fatalf("a task's remember reached the daemon %d time(s)", n)
	}
}
