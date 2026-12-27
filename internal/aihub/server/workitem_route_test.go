package server

// workitem_route_test.go — the authorization regression
// that covers EVERY work-item-addressed route automatically. The route
// list is derived from the literal m.HandleFunc patterns registered in
// routes() (server.go is parsed, not a hand list), so a newly added
// work-item route without the access gate fails this test. For one
// reference the suite first captures what every route answers while no
// work item resolves to it, then creates a work item that resolves to
// that same reference and requires byte-identical answers from a caller
// without access: a non-member, or a key scoped to another project. Which
// role may do what is roles_matrix_test.go's.

import (
	"crypto/ed25519"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
)

// w74rRoute is one literal work-item-addressed route registration.
type w74rRoute struct {
	method  string
	pattern string
	signed  bool
}

// w74rHandleFuncRe matches the literal registrations inside routes():
// method, path pattern and the auth wrapper (auth, or signedMachine with
// its replay lane — A2).
var w74rHandleFuncRe = regexp.MustCompile(
	`m\.HandleFunc\("([A-Z]+) (/api/v1/work-items/\{id\}[^"]*)", s\.(auth\(|signedMachine\(lane\w+, )s\.h\w+\)\)`)

// w74rParseRoutes answers every work-item-addressed route a routes()
// source registers, in registration order.
func w74rParseRoutes(source string) []w74rRoute {
	var out []w74rRoute
	for _, m := range w74rHandleFuncRe.FindAllStringSubmatch(source, -1) {
		out = append(out, w74rRoute{method: m[1], pattern: m[2], signed: strings.HasPrefix(m[3], "signedMachine")})
	}
	return out
}

// w74rServerRoutes reads the live routes() source of server.go.
func w74rServerRoutes(t *testing.T) []w74rRoute {
	t.Helper()
	raw, err := os.ReadFile("server.go")
	if err != nil {
		t.Fatalf("read server.go: %v", err)
	}
	s := string(raw)
	const header = "func (s *Server) routes() {"
	i := strings.Index(s, header)
	if i < 0 {
		t.Fatalf("routes() not found in server.go")
	}
	body := s[i:]
	j := strings.Index(body, "\n}\n")
	if j < 0 {
		t.Fatalf("routes() block end not found in server.go")
	}
	return w74rParseRoutes(body[:j])
}

// w74rPath instantiates a route pattern for one reference.
func w74rPath(r w74rRoute, ref string) string {
	p := strings.ReplaceAll(r.pattern, "{id}", ref)
	p = strings.ReplaceAll(p, "{blocking}", "wi_w74r_blocker")
	return strings.ReplaceAll(p, "{kind}", "blocks")
}

// wiaNorm blanks the echoed reference so the existing and the missing
// answer compare byte-for-byte.
func wiaNorm(body []byte, ref string) string { return strings.ReplaceAll(string(body), ref, "<ref>") }

// wiaConcealed proves one route's answer for an existing work item is
// byte-identical (modulo the echoed reference) to its answer for a
// missing reference: 404 CORE-404, no work-item state or holder data.
func wiaConcealed(t *testing.T, e *srvEnv, key, ref, missing, name, method, suffix string, body any) {
	t.Helper()
	sm, bm := e.do(t, method, "/api/v1/work-items/"+missing+suffix, key, body, nil)
	if sm != 404 || !strings.Contains(string(bm), api.ErrCoreNotFound) {
		t.Errorf("%s: missing reference answered %d %s, want 404 %s", name, sm, bm, api.ErrCoreNotFound)
	}
	se, be := e.do(t, method, "/api/v1/work-items/"+ref+suffix, key, body, nil)
	if se != sm || wiaNorm(be, ref) != wiaNorm(bm, missing) {
		t.Errorf("%s: existing answered %d %s; missing answered %d %s", name, se, be, sm, bm)
	}
	for _, leak := range []string{`"session_fingerprint"`, `"holder_machine"`} {
		if strings.Contains(string(be), leak) {
			t.Errorf("%s: concealed answer leaked %s: %s", name, leak, be)
		}
	}
}

// wiaEventCount answers the WI's event count straight from the store.
func wiaEventCount(t *testing.T, e *srvEnv, wiID string) int {
	t.Helper()
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM wi_events WHERE work_item_id=?1`, wiID).Scan(&n); err != nil {
		t.Fatalf("count events of %s: %v", wiID, err)
	}
	return n
}

// TestWorkItemRouteEnumeratorFindsNewRoute: the enumerator derives its
// list from the literal HandleFunc patterns, so a newly added literal
// work-item route is discovered without editing any hand list — and a
// non-work-item registration stays out.
func TestWorkItemRouteEnumeratorFindsNewRoute(t *testing.T) {
	src := `func (s *Server) routes() {
	m := http.NewServeMux()
	m.HandleFunc("GET /api/v1/work-items/{id}", s.auth(s.hGetWI))
	m.HandleFunc("POST /api/v1/work-items/{id}/future-door", s.auth(s.hFutureDoor))
	m.HandleFunc("POST /api/v1/work-items/{id}/progress-query", s.signedMachine(laneQuery, s.hProgressQuery))
	m.HandleFunc("GET /api/v1/projects/{id}", s.auth(s.hGetProject))
}`
	routes := w74rParseRoutes(src)
	if len(routes) != 3 {
		t.Fatalf("enumerator found %d routes, want 3: %+v", len(routes), routes)
	}
	future := false
	for _, r := range routes {
		if !strings.HasPrefix(r.pattern, "/api/v1/work-items/{id}") {
			t.Fatalf("non-work-item route enumerated: %+v", r)
		}
		if r.pattern == "/api/v1/work-items/{id}/future-door" && r.method == "POST" {
			future = true
		}
	}
	if !future {
		t.Fatalf("a newly added literal work-item route was not discovered: %+v", routes)
	}
	if !routes[2].signed {
		t.Fatalf("the signed wrapper was not recognized: %+v", routes[2])
	}
}

// TestWorkItemRouteCoverageConceals: for one reference, every enumerated
// work-item-addressed route answers a caller without access exactly as
// it answers while no work item resolves to that reference — same
// status, same code, byte-identical body.
func TestWorkItemRouteCoverageConceals(t *testing.T) {
	e := newSrvEnv(t)
	routes := w74rServerRoutes(t)
	if len(routes) < 15 {
		t.Fatalf("the enumerator found only %d work-item routes — the parse is broken: %+v", len(routes), routes)
	}
	// The registered set must contain the known doors; a future route
	// joins them automatically through the same enumeration.
	for _, want := range []string{
		"/api/v1/work-items/{id}", "/api/v1/work-items/{id}/cancel",
		"/api/v1/work-items/{id}/wrap", "/api/v1/work-items/{id}/claim",
		"/api/v1/work-items/{id}/session-verify", "/api/v1/work-items/{id}/session-attach",
		"/api/v1/work-items/{id}/session-end", "/api/v1/work-items/{id}/force-end-session",
		"/api/v1/work-items/{id}/resume-parked", "/api/v1/work-items/{id}/dependencies",
		"/api/v1/work-items/{id}/dependencies/{blocking}/{kind}",
		"/api/v1/work-items/{id}/progress-query", "/api/v1/work-items/{id}/artifact-query",
	} {
		found := false
		for _, r := range routes {
			if r.pattern == want {
				found = true
			}
		}
		if !found {
			t.Fatalf("route %s missing from the enumerated set", want)
		}
	}

	// The reference: the PathName form "<project>-<seq>" of a work item
	// that does not exist yet, so the very same reference is first
	// missing and then resolves.
	if _, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "w74cov"}, e.adminID); err != nil {
		t.Fatalf("project: %v", err)
	}
	ref := "w74cov-1"
	// Two callers without access: a non-member, and a member of the target
	// project whose key is scoped to another one. Each has two machines of
	// its own for the signed relay routes (the missing and the existing
	// capture of one route must not share a signature, or the replay cache
	// refuses the second as a replay).
	outID, outKey := memberUser(t, e, "w74r-nonmember", "")
	scopedID, _ := memberUser(t, e, "w74r-scoped", "")
	viewerID, viewerKey := memberUser(t, e, "w74r-viewer", "")
	own, err := e.admin.CreateProject(core.CreateProjectRequest{Name: "w74own"}, e.adminID)
	if err != nil {
		t.Fatalf("project: %v", err)
	}
	for project, members := range map[string][]api.ProjectMember{
		"w74cov": {{UserID: scopedID, Role: "writer"}, {UserID: viewerID, Role: "viewer"}},
		"w74own": {{UserID: scopedID, Role: "writer"}},
	} {
		if _, err := e.admin.PatchProject(project, core.ProjectPatchRequest{Members: &members}); err != nil {
			t.Fatalf("members of %s: %v", project, err)
		}
	}
	scoped, err := e.admin.CreateAPIKey(scopedID, "w74r-scoped-key", own.ID)
	if err != nil {
		t.Fatalf("scoped key: %v", err)
	}
	type outside struct {
		name, key string
		priv      [2]ed25519.PrivateKey
	}
	callers := []outside{{name: "nonmember", key: outKey}, {name: "scoped", key: scoped.Plain}}
	machineOf := func(c outside, phase int) string { return "m-w74r-" + c.name + string(rune('a'+phase)) }
	for i, id := range []string{outID, scopedID} {
		for phase := range callers[i].priv {
			callers[i].priv[phase], _ = signedMachineFor(t, e, machineOf(callers[i], phase), id)
		}
	}
	sid := strings.Repeat("5a", 16)

	// The body each route gets. A GET/DELETE never decodes it; the POST
	// bodies are the shapes the gates never reach.
	bodyOf := func(r w74rRoute) any {
		switch {
		case r.pattern == "/api/v1/work-items/{id}" && r.method == "PATCH":
			return map[string]any{"goal": "x"}
		case strings.HasSuffix(r.pattern, "/claim"):
			return map[string]any{"session_id": sid, "machine_id": ""}
		case strings.HasSuffix(r.pattern, "/session-verify"):
			return map[string]any{"session_id": sid}
		case strings.HasSuffix(r.pattern, "/session-attach"):
			return map[string]any{"session_id": sid, "machine_id": ""}
		case strings.HasSuffix(r.pattern, "/session-end"):
			return map[string]any{"session_id": sid, "status": "paused"}
		case strings.HasSuffix(r.pattern, "/force-end-session"):
			return map[string]any{"reason": "probe"}
		case strings.HasSuffix(r.pattern, "/dependencies") && r.method == "POST":
			return map[string]any{"blocking_wi_id": "wi_w74r_blocker", "kind": "blocks"}
		default:
			return map[string]any{}
		}
	}
	request := func(r w74rRoute, c outside, phase int) (int, []byte) {
		path := w74rPath(r, ref)
		if r.signed {
			return e.doSigned(t, r.method, path, c.key, machineOf(c, phase), c.priv[phase], 0, bodyOf(r))
		}
		return e.do(t, r.method, path, c.key, bodyOf(r), nil)
	}
	// A memory's work_item_id is a reference too: one attributed to a work
	// item the key cannot read answers like one attributed to a missing one.
	remember := func() (int, []byte) {
		return e.do(t, "POST", "/api/v1/memories", scoped.Plain, map[string]any{
			"project": "w74own", "type": "fact.note", "visibility": "project",
			"content": "attribution probe", "work_item_id": ref,
		}, nil)
	}

	// Phase 1: no work item resolves to the reference yet.
	missing := make(map[string][]byte)
	for _, c := range callers {
		for _, r := range routes {
			code, body := request(r, c, 0)
			if code != 404 || !strings.Contains(string(body), api.ErrCoreNotFound) {
				t.Fatalf("%s %s %s (missing): %d %s, want 404 %s", c.name, r.method, r.pattern, code, body, api.ErrCoreNotFound)
			}
			missing[c.name+r.method+r.pattern] = body
		}
	}
	code, missingMemory := remember()
	if code != 404 || !strings.Contains(string(missingMemory), api.ErrCoreNotFound) {
		t.Fatalf("a memory on a missing work item: %d %s, want 404 %s", code, missingMemory, api.ErrCoreNotFound)
	}

	// Phase 2: a running work item now resolves to the same reference.
	var created struct {
		ID string `json:"id"`
	}
	if code, raw := e.do(t, "POST", "/api/v1/work-items", e.key,
		map[string]any{"project": "w74cov", "goal": "w74r coverage target", "bundle_name": "demo-bundle"}, &created); code != 201 || created.ID == "" {
		t.Fatalf("create coverage target: %d %s", code, raw)
	}
	if code, raw, _ := sessClaim(t, e, created.ID, strings.Repeat("c3", 16), "w74r"); code != 200 {
		t.Fatalf("claim: %d %s", code, raw)
	}
	st, hash, fp, machine := wibSession(t, e, created.ID)
	events := wiaEventCount(t, e, created.ID)
	for _, c := range callers {
		for _, r := range routes {
			code, body := request(r, c, 1)
			if want := missing[c.name+r.method+r.pattern]; code != 404 || string(body) != string(want) {
				t.Fatalf("%s %s %s: existing answered %d %s; missing answered 404 %s (must be byte-identical)", c.name, r.method, r.pattern, code, body, want)
			}
		}
	}
	if code, body := remember(); code != 404 || string(body) != string(missingMemory) {
		t.Fatalf("a memory on an unreadable work item: %d %s; on a missing one: %s", code, body, missingMemory)
	}
	// The scoped key still reaches its own project.
	for _, path := range []string{"/api/v1/projects/w74own", "/api/v1/work-items?project=w74own"} {
		if code, raw := e.do(t, "GET", path, scoped.Plain, nil, nil); code != 200 {
			t.Fatalf("the scoped key's own project: GET %s = %d %s", path, code, raw)
		}
	}
	// A viewer is no outsider: it reads, and a write is the route's AUTH-403.
	for _, suffix := range []string{"", "/dependencies"} {
		if code, raw := e.do(t, "GET", "/api/v1/work-items/"+created.ID+suffix, viewerKey, nil, nil); code != 200 {
			t.Fatalf("viewer GET %s: %d %s", suffix, code, raw)
		}
	}
	for method, suffix := range map[string]string{"POST": "/dependencies", "PATCH": ""} {
		if code, raw := e.do(t, method, "/api/v1/work-items/"+created.ID+suffix, viewerKey,
			bodyOf(w74rRoute{method: method, pattern: "/api/v1/work-items/{id}" + suffix}), nil); code != 403 || errCodeOf(raw) != api.ErrAuthForbidden {
			t.Fatalf("viewer %s %s: %d %s, want 403 %s", method, suffix, code, raw, api.ErrAuthForbidden)
		}
	}

	// The probes wrote nothing and queued no relay.
	if st2, hash2, fp2, machine2 := wibSession(t, e, created.ID); st != api.StatusRunning || st2 != st || hash2 != hash || fp2 != fp || machine2 != machine {
		t.Fatalf("coverage probes changed the session: %q/%q/%q/%q -> %q/%q/%q/%q", st, hash, fp, machine, st2, hash2, fp2, machine2)
	}
	if got := wiaEventCount(t, e, created.ID); got != events {
		t.Fatalf("coverage probes wrote events: %d -> %d", events, got)
	}
	e.srv.pending.mu.Lock()
	defer e.srv.pending.mu.Unlock()
	if n := len(e.srv.pending.items); n != 0 {
		t.Fatalf("a refused relay query was queued: %d pending", n)
	}
}
