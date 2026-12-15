// Tests of the stdio protocol against Tailscale's in-process control server (testcontrol) and DERP/STUN on
// 127.0.0.1, never a real tailnet: tsnode is the desktop client, a second tsnet node in the test is the remote
// host. The bridge keeps one node per process (package state), so the protocol tests run one after another.
package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/ipn"
	"tailscale.com/ipn/store/mem"
	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

const magicDomain = "tail-scale.ts.net"

// ---------------------------------------------------------------- protocol plumbing

type line map[string]json.RawMessage

func str(m line, k string) string {
	var s string
	if err := json.Unmarshal(m[k], &s); err != nil {
		panic("field " + k + " is not a string: " + string(m[k]))
	}
	return s
}

func isOK(m line) bool {
	var b bool
	return json.Unmarshal(m["ok"], &b) == nil && b
}

// readLines decodes every protocol line into a channel; state and proxy events arrive beside the answers.
func readLines(r io.Reader) <-chan line {
	ch := make(chan line, 256)
	go func() {
		sc := bufio.NewScanner(r)
		for sc.Scan() {
			var m line
			if json.Unmarshal(sc.Bytes(), &m) == nil {
				ch <- m
			}
		}
		close(ch)
	}()
	return ch
}

func await(t *testing.T, ch <-chan line, what string, ok func(line) bool) line {
	t.Helper()
	deadline := time.After(60 * time.Second)
	for {
		select {
		case m, open := <-ch:
			if !open {
				t.Fatalf("stdout closed while waiting for %s", what)
			}
			if ok(m) {
				return m
			}
		case <-deadline:
			t.Fatalf("timeout waiting for %s", what)
		}
	}
}

// driver answers requests through the protocol and watches its stdout; state events and answers share the stream.
type driver struct {
	p  *proto
	ch <-chan line
}

func newDriver() *driver {
	rd, wr, err := os.Pipe()
	if err != nil {
		panic(err)
	}
	return &driver{p: newProto(wr), ch: readLines(rd)}
}

func (d *driver) send(t *testing.T, s string) { d.p.handleLine([]byte(s)) }

// keepEnv restores the process-wide directories tsbridge's Start points at the node's dir (TMPDIR included, which
// t.TempDir of the next test needs back).
func keepEnv(t *testing.T) {
	t.Helper()
	for _, e := range []string{"TS_LOGS_DIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "TMPDIR", "HOME"} {
		t.Setenv(e, os.Getenv(e))
	}
}

func (d *driver) reply(t *testing.T, typ string) line {
	t.Helper()
	return await(t, d.ch, "the "+typ+" answer",
		func(m line) bool { return str(m, "type") == typ && m["ok"] != nil })
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v) // the values here are strings and string slices
	return string(b)
}

// ---------------------------------------------------------------- control and the remote host

func startControl(t *testing.T, configure func(*testcontrol.Server)) *testcontrol.Server {
	t.Helper()
	netns.SetEnabled(false) // no SO_MARK / bind-to-device in tests
	t.Cleanup(func() { netns.SetEnabled(true) })
	derpMap := integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	c := &testcontrol.Server{DERPMap: derpMap, DNSConfig: &tailcfg.DNSConfig{Proxied: true}, MagicDNSDomain: magicDomain,
		Logf: logger.Discard}
	if configure != nil {
		configure(c)
	}
	c.HTTPTestServer = httptest.NewUnstartedServer(c)
	c.HTTPTestServer.Start()
	t.Cleanup(c.HTTPTestServer.Close)
	return c
}

// startHostNode is the remote host on the tailnet: http on :80 through its own tsnet listener.
func startHostNode(t *testing.T, c *testcontrol.Server, name string) string {
	t.Helper()
	s := &tsnet.Server{Dir: t.TempDir(), Hostname: name, ControlURL: c.BaseURL(), Store: new(mem.Store), Ephemeral: true,
		Logf: logger.Discard}
	t.Cleanup(func() { s.Close() })
	if err := s.Start(); err != nil {
		t.Fatal(err)
	}
	lc, err := s.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	if c.RequireAuth {
		completeLogin(t, c, lc)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	if _, err := s.Up(ctx); err != nil {
		t.Fatalf("host node up: %v", err)
	}
	ln, err := s.Listen("tcp", ":80")
	if err != nil {
		t.Fatal(err)
	}
	go http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "host=%s path=%s", r.Host, r.URL.Path)
	}))
	return name + "." + magicDomain
}

func completeLogin(t *testing.T, c *testcontrol.Server, lc *local.Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	w, err := lc.WatchIPNBus(ctx, ipn.NotifyInitialState)
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	for {
		n, err := w.Next()
		if err != nil {
			t.Fatalf("host login: %v", err)
		}
		if n.BrowseToURL != nil && *n.BrowseToURL != "" && c.CompleteAuth(*n.BrowseToURL) {
			return
		}
	}
}

// connect sends one CONNECT through the local proxy and returns the status line.
func connect(t *testing.T, addr, target, user, pass string) string {
	t.Helper()
	nc, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	req := "CONNECT " + target + " HTTP/1.1\r\nHost: " + target + "\r\n"
	if user != "" {
		req += "Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass)) + "\r\n"
	}
	_, _ = io.WriteString(nc, req+"\r\n")
	line, _ := bufio.NewReader(nc).ReadString('\n')
	return strings.TrimSpace(line)
}

// ---------------------------------------------------------------- the protocol over testcontrol

// The desktop's path: start → the proxy event and NeedsLogin with the account-less info → (the user approves the
// URL) → Running with account, tailnet and DNS name → node, targets and probe answers → the proxy's credential
// check and allowlist → logout → login → close. Unknown types are answered, unparsable lines are skipped.
func TestProtocolLifecycleOverTestcontrol(t *testing.T) {
	keepEnv(t)
	c := startControl(t, func(c *testcontrol.Server) { c.RequireAuth = true; c.AllNodesSameUser = true })
	host := startHostNode(t, c, "station")
	dir := t.TempDir()
	d := newDriver()

	d.send(t, `{"type":"start","dir":`+mustJSON(dir)+`,"hostname":"desktop-test","controlURL":`+mustJSON(c.BaseURL())+`,"authKey":""}`)
	if rep := d.reply(t, "start"); !isOK(rep) {
		t.Fatalf("start answer: %v", rep)
	}
	proxy := await(t, d.ch, "the proxy event", func(m line) bool { return str(m, "type") == "proxy" })
	addr, user, pass := str(proxy, "addr"), str(proxy, "user"), str(proxy, "pass")
	if !strings.HasPrefix(addr, "127.0.0.1:") || !strings.HasPrefix(user, "pf-") || len(pass) != 32 {
		t.Fatalf("proxy event: %v", proxy)
	}

	need := await(t, d.ch, "NeedsLogin with a login URL", func(m line) bool {
		return str(m, "type") == "state" && str(m, "state") == "NeedsLogin" && str(m, "authURL") != ""
	})
	if !strings.HasPrefix(str(need, "authURL"), c.BaseURL()+"/auth/") {
		t.Fatalf("login URL %q is not at the control server", str(need, "authURL"))
	}
	if !strings.Contains(string(need["info"]), `"state":"NeedsLogin"`) || strings.Contains(string(need["info"]), "loginName") {
		t.Fatalf("NeedsLogin info: %s", need["info"])
	}
	if !c.CompleteAuth(str(need, "authURL")) {
		t.Fatal("CompleteAuth")
	}
	run := await(t, d.ch, "Running with the account", func(m line) bool {
		return str(m, "type") == "state" && str(m, "state") == "Running" && strings.Contains(string(m["info"]), `"loginName"`)
	})
	if !strings.Contains(string(run["info"]), `"magicDNSSuffix":"`+magicDomain+`"`) ||
		!strings.Contains(string(run["info"]), `"dnsName":"desktop-test.`+magicDomain+`"`) {
		t.Fatalf("Running info: %s", run["info"])
	}

	d.send(t, `{"type":"node"}`)
	if node := d.reply(t, "node"); !isOK(node) || !strings.Contains(string(node["node"]), `"state":"Running"`) {
		t.Fatalf("node answer: %v", node)
	}

	// the proxy: the credential is required, the allowlist is enforced, an allowed host answers
	d.send(t, `{"type":"targets","list":[`+mustJSON(host+":80")+`,`+mustJSON(host+":8443")+`]}`)
	if rep := d.reply(t, "targets"); !isOK(rep) {
		t.Fatalf("targets answer: %v", rep)
	}
	if ln := connect(t, addr, host+":80", "", ""); !strings.Contains(ln, " 407 ") {
		t.Fatalf("CONNECT without the credential: %q, want 407", ln)
	}
	if ln := connect(t, addr, "elsewhere.example:80", user, pass); !strings.Contains(ln, " 403 ") {
		t.Fatalf("CONNECT off the allowlist: %q, want 403", ln)
	}
	var opened string // a fresh peer path can take a few seconds; the proxy retries the dial for 8 s per attempt
	for i := 0; i < 6; i++ {
		if opened = connect(t, addr, host+":80", user, pass); strings.Contains(opened, " 200 ") {
			break
		}
		time.Sleep(2 * time.Second)
	}
	if !strings.Contains(opened, " 200 ") {
		t.Fatalf("CONNECT with the credential: %q, want 200", opened)
	}

	d.send(t, `{"type":"probe","target":`+mustJSON(host+":80")+`,"timeoutMs":10000}`)
	if probe := d.reply(t, "probe"); !isOK(probe) || !strings.Contains(string(probe["result"]), `"ok":true`) {
		t.Fatalf("probe answer: %v", probe)
	}

	d.send(t, `{"type":"no-such-request"}`)
	if rep := d.reply(t, "no-such-request"); isOK(rep) || str(rep, "error") != "tsnode: unknown type" {
		t.Fatalf("unknown type answer: %v", rep)
	}
	d.send(t, "not json at all")
	d.send(t, `{"type":"node"}`)
	if node := d.reply(t, "node"); !isOK(node) { // the unparsable line ended nothing
		t.Fatalf("node after a bad line: %v", node)
	}

	d.send(t, `{"type":"logout"}`)
	if rep := d.reply(t, "logout"); !isOK(rep) {
		t.Fatalf("logout answer: %v", rep)
	}
	relog := await(t, d.ch, "NeedsLogin with a fresh URL", func(m line) bool {
		return str(m, "type") == "state" && str(m, "state") == "NeedsLogin" && str(m, "authURL") != "" &&
			str(m, "authURL") != str(need, "authURL")
	})
	d.send(t, `{"type":"login"}`)
	if rep := d.reply(t, "login"); !isOK(rep) {
		t.Fatalf("login answer: %v", rep)
	}
	// the control server may hand the restarted node's session the same URL it announced before, so the login
	// request needs no second event: approving the URL it already reported brings the node back
	if !c.CompleteAuth(str(relog, "authURL")) {
		t.Fatal("CompleteAuth after re-login")
	}
	await(t, d.ch, "Running after re-login", func(m line) bool {
		return str(m, "type") == "state" && str(m, "state") == "Running" && strings.Contains(string(m["info"]), `"loginName"`)
	})

	d.send(t, `{"type":"close"}`)
	if rep := d.reply(t, "close"); !isOK(rep) {
		t.Fatalf("close answer: %v", rep)
	}
	d.send(t, `{"type":"node"}`)
	if node := d.reply(t, "node"); !strings.Contains(string(node["node"]), `"state":"Stopped"`) {
		t.Fatalf("node after close: %v", node)
	}
}

// stdin ending stops the node.
func TestStdinEndStopsTheNode(t *testing.T) {
	keepEnv(t)
	c := startControl(t, nil)
	d := newDriver()
	d.send(t, `{"type":"start","dir":`+mustJSON(t.TempDir())+`,"hostname":"desktop-eof","controlURL":`+mustJSON(c.BaseURL())+`,"authKey":""}`)
	if rep := d.reply(t, "start"); !isOK(rep) {
		t.Fatalf("start answer: %v", rep)
	}
	if err := serve(d.p, strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
	d.send(t, `{"type":"node"}`)
	if node := d.reply(t, "node"); !strings.Contains(string(node["node"]), `"state":"Stopped"`) {
		t.Fatalf("node after stdin ended: %v", node)
	}
}

// ---------------------------------------------------------------- the Host files and the answer shapes

func TestHostStateFiles(t *testing.T) {
	buf := new(lineBuf)
	p := newProto(buf)
	dir := t.TempDir()
	p.host.setDir(dir)
	if b, err := p.host.ReadState("absent"); err != nil || b != nil {
		t.Fatalf("ReadState of an absent key: %v %v", b, err)
	}
	if err := p.host.WriteState("profile-αβ/../escape", []byte(`{"privkey":"x"}`)); err != nil {
		t.Fatal(err)
	}
	if b, err := p.host.ReadState("profile-αβ/../escape"); err != nil || string(b) != `{"privkey":"x"}` {
		t.Fatalf("ReadState: %v %v", b, err)
	}
	sd := filepath.Join(dir, "state")
	ents, err := os.ReadDir(sd)
	if err != nil || len(ents) != 1 {
		t.Fatalf("state dir: %v %v", ents, err)
	}
	if fi, err := ents[0].Info(); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("state file mode: %v (%v)", fi.Mode(), err)
	}
	if si, err := os.Stat(sd); err != nil || si.Mode().Perm() != 0o700 {
		t.Fatalf("state dir mode: %v (%v)", si.Mode(), err)
	}

	p.host.OnState("NeedsLogin", "https://login.example/a", `{"state":"NeedsLogin"}`)
	if got, want := buf.last(), `{"type":"state","state":"NeedsLogin","authURL":"https://login.example/a","info":{"state":"NeedsLogin"}}`; got != want {
		t.Fatalf("state event: %s, want %s", got, want)
	}
	p.host.OnState("Running", "", `not json`)
	if got, want := buf.last(), `{"type":"state","state":"Running","authURL":"","info":{}}`; got != want {
		t.Fatalf("state event with bad info: %s, want %s", got, want)
	}
}

func TestUnknownTypeAndUnparsableLines(t *testing.T) {
	buf := new(lineBuf)
	p := newProto(buf)
	p.handleLine([]byte(`  `))
	p.handleLine([]byte(`{"type":"zzz"}`))
	if got, want := buf.last(), `{"type":"zzz","ok":false,"error":"tsnode: unknown type"}`; got != want {
		t.Fatalf("unknown type: %s, want %s", got, want)
	}
	buf.lns = nil
	p.handleLine([]byte("not json"))
	p.handleLine([]byte(`{"type":"node"}`)) // whatever the node's state is, the answer carries it as an object
	if got, want := buf.last(), `{"type":"node","ok":true,"node":{"state":"`; !strings.HasPrefix(got, want) {
		t.Fatalf("node answer: %s", got)
	}
	if len(buf.lns) != 1 {
		t.Fatalf("the unparsable line was not skipped: %d lines", len(buf.lns))
	}
}

// lineBuf keeps the protocol lines written to it, for the tests to read back (the writes come from one goroutine).
type lineBuf struct{ lns []string }

func (b *lineBuf) Write(p []byte) (int, error) {
	b.lns = append(b.lns, strings.Split(strings.TrimSuffix(string(p), "\n"), "\n")...)
	return len(p), nil
}

func (b *lineBuf) last() string {
	if len(b.lns) == 0 {
		return ""
	}
	return b.lns[len(b.lns)-1]
}
