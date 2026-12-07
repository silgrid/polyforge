package aihubcall

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

var vecPath = filepath.Join("..", "..", "tables", "aihubclient-vectors.json")

const regen = "PF_WRITE_B3_VECTORS=1 go test ./conformance/go/aihubcall (from the repository root)"

// pair is one header line.
type pair [2]string

// body is bytes as text when they are UTF-8, base64 otherwise.
type body struct {
	Text *string `json:"text,omitempty"`
	B64  *string `json:"b64,omitempty"`
}

func mkBody(b []byte) body {
	if utf8.Valid(b) {
		s := string(b)
		return body{Text: &s}
	}
	s := base64.StdEncoding.EncodeToString(b)
	return body{B64: &s}
}

func (b body) bytes() []byte {
	if b.Text != nil {
		return []byte(*b.Text)
	}
	if b.B64 != nil {
		raw, err := base64.StdEncoding.DecodeString(*b.B64)
		if err != nil {
			panic(err)
		}
		return raw
	}
	return nil
}

type canned struct {
	Status  int    `json:"status"`
	Headers []pair `json:"headers,omitempty"`
	Body    body   `json:"body"`
}

type recorded struct {
	Method  string `json:"method"`
	URI     string `json:"uri"`
	Headers []pair `json:"headers"`
	Body    body   `json:"body"`
}

type clientCfg struct {
	APIKey    string `json:"api_key"`
	Header    []pair `json:"header,omitempty"`
	MachineID string `json:"machine_id,omitempty"`
	SeedHex   string `json:"seed_hex,omitempty"`
	// BasePath is appended to the capture server's origin for BaseURL.
	BasePath string `json:"base_path,omitempty"`
}

type vector struct {
	Name      string     `json:"name"`
	Client    clientCfg  `json:"client"`
	Calls     []Call     `json:"calls"`
	Responses []canned   `json:"responses"`
	Requests  []recorded `json:"requests"`
	Results   []Result   `json:"results"`
}

type urlVec struct {
	In            string  `json:"in"`
	PathEscape    string  `json:"path_escape"`
	QueryEscape   string  `json:"query_escape"`
	PathUnescape  *string `json:"path_unescape"`
	QueryUnescape *string `json:"query_unescape"`
}

type valuesVec struct {
	Pairs  []pair `json:"pairs"`
	Encode string `json:"encode"`
}

type durationVec struct {
	Ns   int64  `json:"ns,string"`
	Want string `json:"want"`
}

type journalOp struct {
	Op    string                         `json:"op"`
	Entry *aihubclient.LeaseJournalEntry `json:"entry,omitempty"`
	ID    string                         `json:"id,omitempty"`
	Err   bool                           `json:"err"`
	// After is the journal file after the op (absent: no file).
	After *body `json:"after"`
	// Entries is Entries()'s answer after the op, json.Marshal'd.
	Entries string `json:"entries"`
}

type journalVec struct {
	Name    string      `json:"name"`
	Initial *body       `json:"initial"`
	Ops     []journalOp `json:"ops"`
}

type file struct {
	Comment   string        `json:"comment"`
	Vectors   []vector      `json:"vectors"`
	URL       []urlVec      `json:"url"`
	Values    []valuesVec   `json:"values"`
	Durations []durationVec `json:"durations"`
	Journal   []journalVec  `json:"lease_journal"`
}

// capture is the canned-answer server. It speaks HTTP/1.1 over raw TCP so
// what it records is what the client put on the wire — every header line,
// Host and Content-Length: 0 included — not what a server library makes of
// it. User-Agent and Connection are left out: the TS client is no
// Go-http-client and Node manages its own connection header.
type capture struct {
	mu        sync.Mutex
	queue     []canned
	got       []recorded
	origin    string
	originAlt string
}

func (c *capture) serve(ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go c.conn(conn)
	}
}

func (c *capture) conn(conn net.Conn) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			return
		}
		parts := strings.SplitN(strings.TrimRight(line, "\r\n"), " ", 3)
		if len(parts) != 3 {
			return
		}
		var hs []pair
		length := 0
		for {
			h, err := br.ReadString('\n')
			if err != nil {
				return
			}
			h = strings.TrimRight(h, "\r\n")
			if h == "" {
				break
			}
			name, value, _ := strings.Cut(h, ":")
			name, value = strings.ToLower(name), strings.TrimSpace(value)
			if name == "content-length" {
				length, _ = strconv.Atoi(value)
			}
			if name == "user-agent" || name == "connection" {
				continue
			}
			hs = append(hs, pair{name, c.placeholders(value)})
		}
		raw := make([]byte, length)
		if _, err := io.ReadFull(br, raw); err != nil {
			return
		}
		sort.SliceStable(hs, func(i, j int) bool { return hs[i][0] < hs[j][0] })
		c.mu.Lock()
		c.got = append(c.got, recorded{Method: parts[0], URI: parts[1], Headers: hs, Body: mkBody(raw)})
		var resp canned
		if len(c.queue) > 0 {
			resp, c.queue = c.queue[0], c.queue[1:]
		} else {
			resp = canned{Status: 599, Headers: []pair{{"Content-Type", "text/plain"}}, Body: mkBody([]byte("no canned response"))}
		}
		c.mu.Unlock()
		var out bytes.Buffer
		fmt.Fprintf(&out, "HTTP/1.1 %d %s\r\n", resp.Status, http.StatusText(resp.Status))
		for _, h := range resp.Headers {
			v := strings.ReplaceAll(h[1], "{{origin_alt}}", c.originAlt)
			fmt.Fprintf(&out, "%s: %s\r\n", h[0], strings.ReplaceAll(v, "{{origin}}", c.origin))
		}
		b := resp.Body.bytes()
		if resp.Status != 204 && resp.Status != 304 {
			fmt.Fprintf(&out, "Content-Length: %d\r\n", len(b))
		}
		out.WriteString("\r\n")
		if parts[0] != "HEAD" && resp.Status != 204 && resp.Status != 304 {
			out.Write(b)
		}
		if _, err := conn.Write(out.Bytes()); err != nil {
			return
		}
	}
}

func (c *capture) placeholders(s string) string {
	s = strings.ReplaceAll(s, c.origin, "{{origin}}")
	s = strings.ReplaceAll(s, c.originAlt, "{{origin_alt}}")
	s = strings.ReplaceAll(s, strings.TrimPrefix(c.origin, "http://"), "{{host}}")
	return strings.ReplaceAll(s, strings.TrimPrefix(c.originAlt, "http://"), "{{host_alt}}")
}

func seedHex(label string) string {
	s := sha256.Sum256([]byte("pf286-b3-aihubclient-" + label))
	return hex.EncodeToString(s[:])
}

func gz(s string) body {
	var b bytes.Buffer
	w := gzip.NewWriter(&b)
	_, _ = w.Write([]byte(s))
	_ = w.Close()
	return mkBody(b.Bytes())
}

func text(s string) body { return mkBody([]byte(s)) }

func jsonResp(status int, s string) canned {
	return canned{Status: status, Headers: []pair{{"Content-Type", "application/json"}}, Body: text(s)}
}

func ok(s string) canned { return jsonResp(200, s) }

func call(name string, args ...any) Call {
	c := Call{Name: name}
	for _, a := range args {
		if raw, isRaw := a.(json.RawMessage); isRaw {
			c.Args = append(c.Args, raw)
			continue
		}
		b, err := json.Marshal(a)
		if err != nil {
			panic(err)
		}
		c.Args = append(c.Args, b)
	}
	return c
}

func js(s string) json.RawMessage { return json.RawMessage(s) }

const wiJSON = `{"id":"wi_1","slug":"p#1","seq":1,"project_id":"prj_1","project":"p","goal":"g <&>","content":"c","parent_id":null,"status":"ready","priority":"normal","milestone":null,"labels":["b","a"],"attrs":{"z":1,"a":{"n":[1.5,"x"]}},"reporter":"usr_1","assignee":null,"waiting_on":null,"bundle_name":"develop","created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-01T00:00:01Z","closed_at":null,"unknown_field":{"k":true}}`

func defaultClient() clientCfg {
	return clientCfg{APIKey: "pfk_test_key", Header: []pair{{"X-PF-Profile", "p1"}}, MachineID: "mach-1", SeedHex: seedHex("m1")}
}

func vectors() []vector {
	d := defaultClient()
	bare := clientCfg{APIKey: "pfk_test_key"}
	nokey := clientCfg{MachineID: "mach-1", SeedHex: seedHex("m1")}
	v := func(name string, cl clientCfg, c Call, resps ...canned) vector {
		return vector{Name: name, Client: cl, Calls: []Call{c}, Responses: resps}
	}
	html := "<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center>" +
		strings.Repeat("<p>上游服务暂不可用 — upstream unavailable</p>", 8) + "</body></html>"
	redirect := func(status int, loc string) canned {
		return canned{Status: status, Headers: []pair{{"Location", loc}, {"Content-Type", "text/html"}}, Body: text("moved")}
	}
	tenRedirects := make([]canned, 10)
	for i := range tenRedirects {
		tenRedirects[i] = redirect(302, "/loop")
	}
	full := `{"project":"p","goal":"build <it> & ship","content":"body","parent_id":"wi_parent","priority":"high","milestone":"m1","labels":["x","y"],"attrs":{"b":2,"a":{"deep":[true,null,1e21]}},"bundle_name":"develop","repo_inventory":[ {"name": "polyforge"} ],"after":["p#1","wi_2"],"exclusive":true,"status":"ready","source":"schedule:integrate","relations":[{"kind":"fixes","from":"p#7"},{"kind":"follows_up","from":"wi_3"}]}`
	return []vector{
		// the generic doors
		v("Do GET", d, call("Do", "GET", "/api/v1/me", nil), ok(`{"id":"usr_1"}`)),
		v("Do POST compacts and escapes the body", d, call("Do", "POST", "/api/v1/x", js(`{ "b" : "<&> ", "a": [1, 2.5e3, -0.0] }`)), ok("  {\"ok\": true}  \n")),
		v("Do POST empty object", d, call("Do", "POST", "/api/v1/x", js(`{}`)), ok(`{}`)),
		v("Do DELETE no body, no out", d, call("DoNoOut", "DELETE", "/api/v1/x", nil), canned{Status: 204}),
		v("Do PUT 201 empty body", d, call("Do", "PUT", "/api/v1/x", js(`[1]`)), jsonResp(201, "")),
		v("Do PATCH no body", d, call("Do", "PATCH", "/api/v1/x", nil), ok(`1`)),
		v("Do HEAD", d, call("DoNoOut", "HEAD", "/api/v1/x", nil), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}}}),
		v("DoContext", d, call("DoContext", "GET", "/api/v1/ctx", nil), ok(`[]`)),
		v("2xx invalid JSON", d, call("Do", "GET", "/api/v1/x", nil), ok(`not json`)),
		v("2xx JSON with a byte order mark", d, call("Do", "GET", "/api/v1/x", nil), ok("\ufeff{}")),
		v("2xx JSON with trailing garbage", d, call("Do", "GET", "/api/v1/x", nil), ok(`{} x`)),
		v("2xx null", d, call("Do", "GET", "/api/v1/x", nil), ok(` null `)),
		v("2xx string", d, call("Do", "GET", "/api/v1/x", nil), ok(`"s"`)),
		v("2xx invalid UTF-8 inside a string", d, call("Do", "GET", "/api/v1/x", nil), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}}, Body: mkBody([]byte("{\"t\":\"a\xff\xe2\x82b\"}"))}),
		v("2xx gzip", d, call("Do", "GET", "/api/v1/big", nil), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}, {"Content-Encoding", "gzip"}}, Body: gz(`{"items":[` + strings.Repeat(`{"goal":"x"},`, 200) + `{}]}`)}),
		v("2xx GZIP upper case", d, call("Do", "GET", "/api/v1/big", nil), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}, {"Content-Encoding", "GZIP"}}, Body: gz(`{"a":1}`)}),
		v("2xx gzip header on a plain body", d, call("Do", "GET", "/api/v1/big", nil), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}, {"Content-Encoding", "gzip"}}, Body: text(`{"a":1}`)}),
		v("2xx deflate is not decoded", d, call("Do", "GET", "/api/v1/x", nil), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}, {"Content-Encoding", "deflate"}}, Body: text(`{"a":1}`)}),
		v("base URL with a path prefix", clientCfg{APIKey: "k", BasePath: "/prefix/"}, call("Do", "GET", "/api/v1/me", nil), ok(`{}`)),
		v("query kept, fragment dropped", d, call("Do", "GET", "/api/v1/x?a=b&c=%20d+e#frag", nil), ok(`{}`)),
		v("bad escape in the path", d, call("Do", "GET", "/api/v1/x/%zz", nil)),
		v("bad escape in the fragment", d, call("Do", "GET", "/api/v1/x#%zz", nil)),
		v("bad escape in the query is sent", d, call("Do", "GET", "/api/v1/x?q=%zz", nil), ok(`{}`)),
		v("space and quote in the path", d, call("Do", "GET", "/api/v1/a b/\"c\"/ü", nil), ok(`{}`)),
		v("space and semicolon in the path", d, call("Do", "GET", "/api/v1/a b;c,d/%3B?q", nil), ok(`{}`)),
		v("reserved characters in the path", d, call("Do", "GET", "/api/v1/a;b,c/d:e@f/$&+=/%3B%2F%3f", nil), ok(`{}`)),
		v("lone question mark", d, call("Do", "GET", "/api/v1/x?", nil), ok(`{}`)),
		v("two question marks", d, call("Do", "GET", "/api/v1/x??", nil), ok(`{}`)),
		v("control character", d, call("Do", "GET", "/api/v1/x\x01", nil)),
		v("no api key", clientCfg{}, call("Do", "GET", "/api/v1/me", nil), ok(`{}`)),
		v("extra headers, repeated", clientCfg{APIKey: "k", Header: []pair{{"x-pf-profile", "a"}, {"X-Pf-Profile", "b"}, {"x-custom_name", "c"}}}, call("Do", "POST", "/api/v1/x", js(`{}`)), ok(`{}`)),
		{Name: "SetAPIKey swaps the credential", Client: d, Calls: []Call{call("SetAPIKey", "pfk_rotated"), call("Me")}, Responses: []canned{ok(`{"id":"usr_1"}`)}},
		{Name: "SetAPIKey to empty drops it", Client: d, Calls: []Call{call("SetAPIKey", ""), call("Me")}, Responses: []canned{ok(`{}`)}},

		// redirects (Go's http.Client follows them)
		v("302 turns POST into GET", d, call("Do", "POST", "/api/v1/x", js(`{"a":1}`)), redirect(302, "/next?q=1"), ok(`{"hop":2}`)),
		v("301 GET", d, call("Do", "GET", "/api/v1/x", nil), redirect(301, "{{origin}}/abs"), ok(`{}`)),
		v("303 PUT", d, call("Do", "PUT", "/api/v1/x", js(`{"a":1}`)), redirect(303, "/next"), ok(`{}`)),
		v("307 keeps POST and its body", d, call("Do", "POST", "/api/v1/x", js(`{"a":1}`)), redirect(307, "/next"), ok(`{}`)),
		v("308 keeps PATCH and its body", d, call("Do", "PATCH", "/api/v1/x", js(`{"a":1}`)), redirect(308, "next"), ok(`{}`)),
		v("307 then 302 drops the body", d, call("Do", "POST", "/api/v1/x", js(`{"a":1}`)), redirect(307, "/one"), redirect(302, "/two"), redirect(307, "/three"), ok(`{}`)),
		v("302 without Location", d, call("Do", "GET", "/api/v1/x", nil), canned{Status: 302, Headers: []pair{{"Content-Type", "text/plain"}}, Body: text("no location")}),
		v("ten redirects", d, call("Do", "GET", "/api/v1/x", nil), tenRedirects...),
		v("cross-host redirect strips the credential", d, call("Do", "POST", "/api/v1/x", js(`{"a":1}`)), redirect(307, "{{origin_alt}}/elsewhere"), ok(`{}`)),
		v("bad Location", d, call("Do", "GET", "/api/v1/x", nil), redirect(302, "%zz")),
		v("304 is not followed", d, call("Do", "GET", "/api/v1/x", nil), canned{Status: 304, Headers: []pair{{"Location", "/elsewhere"}}}),
		v("signed request redirected", d, call("SignedDo", "POST", "/api/v1/machines/x", js(`{"a":1}`)), redirect(302, "/next"), ok(`{}`)),

		// error mapping
		v("envelope", d, call("GetWorkItemRaw", "wi_404"), jsonResp(404, `{"code":"CORE-404","detail":"no such work item"}`)),
		v("envelope with extra", d, call("GetWorkItemRaw", "wi_1"), jsonResp(409, `{"code":"CORE-409","detail":"stale","extra":{ "current" : {"a": 1} },"other":1}`)),
		v("envelope with array extra", d, call("GetWorkItemRaw", "wi_1"), jsonResp(400, ` {"code":"CORE-400","extra":[1, 2]} `)),
		v("proxy HTML page", d, call("GetWorkItemRaw", "wi_1"), canned{Status: 502, Headers: []pair{{"Content-Type", "text/html"}}, Body: text(html)}),
		v("empty 500", d, call("GetWorkItemRaw", "wi_1"), canned{Status: 500, Headers: []pair{{"Content-Type", "text/plain"}}}),
		v("envelope with an empty code", d, call("GetWorkItemRaw", "wi_1"), jsonResp(403, `{"code":"","detail":"x"}`)),
		v("JSON string error body", d, call("GetWorkItemRaw", "wi_1"), jsonResp(400, `"bad"`)),
		v("code of the wrong type", d, call("GetWorkItemRaw", "wi_1"), jsonResp(401, `{"code":5,"detail":"x"}`)),
		v("detail of the wrong type", d, call("GetWorkItemRaw", "wi_1"), jsonResp(401, `{"code":"AUTH-401","detail":5}`)),
		v("null error body", d, call("GetWorkItemRaw", "wi_1"), jsonResp(418, `null`)),
		v("invalid UTF-8 error page", d, call("GetWorkItemRaw", "wi_1"), canned{Status: 503, Headers: []pair{{"Content-Type", "text/plain"}}, Body: mkBody([]byte(strings.Repeat("é", 150) + "\xff\xe2\x82" + strings.Repeat("ü", 100)))}),
		v("envelope with invalid UTF-8 in the detail", d, call("GetWorkItemRaw", "wi_1"), canned{Status: 400, Headers: []pair{{"Content-Type", "application/json"}}, Body: mkBody([]byte("{\"code\":\"CORE-400\",\"detail\":\"a\xe2\x82b\xed\xa0\x80c\"}"))}),
		v("200 runes exactly", d, call("GetWorkItemRaw", "wi_1"), canned{Status: 500, Headers: []pair{{"Content-Type", "text/plain"}}, Body: text(strings.Repeat("é", 200))}),
		v("201 runes", d, call("GetWorkItemRaw", "wi_1"), canned{Status: 500, Headers: []pair{{"Content-Type", "text/plain"}}, Body: text(strings.Repeat("é", 201))}),
		v("typed answer of the wrong shape", d, call("GetWorkItem", "wi_1"), ok(`{"id":5}`)),
		v("typed answer empty", d, call("GetWorkItem", "wi_1"), ok(``)),
		v("typed refusal", d, call("GetWorkItem", "wi_1"), jsonResp(404, `{"code":"CORE-404","detail":"gone"}`)),
		v("599 status", d, call("Me"), canned{Status: 599, Headers: []pair{{"Content-Type", "text/plain"}}, Body: text("x")}),

		// the machine face
		v("signed without identity", bare, call("SignedDo", "POST", "/api/v1/machines/x", js(`{}`))),
		v("signed with a key but no machine id", clientCfg{APIKey: "k", SeedHex: seedHex("m1")}, call("SignedDo", "POST", "/api/v1/machines/x", js(`{}`))),
		v("signed GET with a query", d, call("SignedDo", "GET", "/api/v1/machines/inbox?faces=q&wait=1s", nil), ok(`{"queries":[],"messages":null}`)),
		v("signed without an api key", nokey, call("SignedDo", "POST", "/api/v1/machines/x", js(`{"a":"<"}`)), ok(`{}`)),
		v("signed bad escape", d, call("SignedDo", "POST", "/api/v1/x/%zz", js(`{}`))),
		v("signed refusal", d, call("SignedDo", "POST", "/api/v1/machines/x", js(`{}`)), jsonResp(401, `{"code":"AUTH-401","detail":"machine signature is missing, invalid, or out of the ±300 s window"}`)),
		v("Heartbeat", d, call("Heartbeat", js(`{"machine_id":"mach-1","runtime_version":"0.3.0-dev.29","live_wi_ids":[],"public_key":"cGs=","role":"interactive","capability":{"methods":["progress_query"]}}`)), ok(`{"registered":true,"machine_id":"mach-1","operator_id":"usr_1","machine_face_version":2,"role":"interactive","extra":1}`)),
		v("Heartbeat nil live ids", d, call("Heartbeat", js(`{"machine_id":"mach-1"}`)), ok(`{"registered":false}`)),
		v("WriteAttrs slug", d, call("WriteAttrs", "p#1", js(`{"key":"landing","value":{ "pr" : "https://x/1" },"if":{"landing":null},"owner_message":{"words":"ok","by":"usr_1","at":"t"}}`)), ok(wiJSON)),
		v("WriteAttrs pre-encoded slug", d, call("WriteAttrs", "p%231", js(`{"key":"k","value":1}`)), ok(wiJSON)),
		v("WriteAttrs unicode ref", d, call("WriteAttrs", "项目#7", js(`{"key":"k","value":"v"}`)), ok(`{}`)),
		v("Inbox long poll", d, call("Inbox", "queries", 25000), ok(`{"queries":[{"id":"q1","kind":"progress","work_item":"wi_1"}],"messages":null}`)),
		v("Inbox no wait", d, call("Inbox", "a b&c", 0), ok(`{}`)),
		v("Inbox fractional wait", d, call("Inbox", "messages", 1500), ok(`{}`)),
		v("Inbox minutes", d, call("Inbox", "queries", 90000), ok(`{}`)),
		v("AnswerQuery", d, call("AnswerQuery", "q/1", js(`{"holder_machine":"mach-1","local":true,"snapshot":{ "s" : 1 },"error":{"code":"CORE-404"}}`)), canned{Status: 204}),
		v("ProgressQuery", d, call("ProgressQuery", "p#1", ""), ok(`{"holder_machine":"m2","snapshot":{"step":"build"}}`)),
		v("ArtifactQuery", d, call("ProgressQuery", "wi_1", "artifacts/a b.md"), ok(`{"holder_machine":"m2","artifact":{"path":"a"}}`)),
		v("AcquireLease", d, call("AcquireLease", "landing", js(`{"repo":"polyforge","branch":"main","request_id":"req_1","work_item":"wi_1","nonce":"ignored"}`)), ok(`{"kind":"landing","key":"polyforge@main","request_id":"req_1","status":"granted","token":"tok","held_since":"t"}`)),
		v("RenewLease", d, call("RenewLease", "landing", js(`{"key":"k","request_id":"req_1","work_item":"wi_1","token":"tok"}`)), ok(`{"kind":"landing","key":"k","request_id":"req_1","status":"granted"}`)),
		v("ReleaseLease", d, call("ReleaseLease", "land ing", js(`{"key":"k","request_id":"req_1","work_item":"wi_1"}`)), ok(`{"status":"released"}`)),
		v("LookupLease", d, call("LookupLease", "req/1", "p#1"), ok(`{"status":"queued","position":2,"queued_ms":1500}`)),

		// every method once
		v("GetWorkItem slug", d, call("GetWorkItem", "task#1"), ok(wiJSON)),
		v("GetWorkItem pre-encoded", d, call("GetWorkItem", "workbench%231"), ok(`{}`)),
		v("GetWorkItem malformed escape", d, call("GetWorkItem", "a%zz#1"), ok(`{}`)),
		v("GetWorkItem slash and space", d, call("GetWorkItem", "a/b c?d"), ok(`{}`)),
		v("GetWorkItem plus", d, call("GetWorkItem", "a+b%2Bc"), ok(`{}`)),
		v("GetWorkItemEvents", d, call("GetWorkItemEvents", "wi_1"), ok(`{"id":"wi_1","attrs":{"events":[{"id":1,"created_at":"t","actor":"usr_1","type":"session.claimed","payload":{ "a" : [1] }},{"id":2,"created_at":"t2","type":"x","payload":null}]}}`)),
		v("GetWorkItemEvents none", d, call("GetWorkItemEvents", "wi_1"), ok(`{"id":"wi_1"}`)),
		v("Queue", d, call("Queue", "my proj/x"), ok(`{"items":[`+wiJSON+`]}`)),
		v("CreateWorkItem full", d, call("CreateWorkItem", js(full)), jsonResp(201, `{"id":"wi_9"}`)),
		v("CreateWorkItem minimal", d, call("CreateWorkItem", js(`{"project":"p","goal":"g","content":null,"labels":[],"attrs":{},"after":[],"exclusive":false}`)), jsonResp(201, `{"id":"wi_9"}`)),
		v("CreateWorkItem empty content", d, call("CreateWorkItem", js(`{"project":"p","goal":"","content":"","repo_inventory":null}`)), jsonResp(201, `{"id":"wi_9"}`)),
		v("GetWorkItemRaw", d, call("GetWorkItemRaw", "workbench%231"), ok(wiJSON)),
		v("PatchWorkItem", d, call("PatchWorkItem", "wi_1", js(`{"goal":"g","labels":["x"],"n":1e21,"m":0.000001,"z":null,"a":{"y":1,"b":2}}`)), ok(wiJSON)),
		v("PatchWorkItem nil map", d, call("PatchWorkItem", "wi_1", js(`null`)), ok(wiJSON)),
		v("AddComment", d, call("AddComment", "p#1", js(`{"body":"looks good <3","reply_to":"cmt_1"}`)), jsonResp(201, `{"id":"cmt_2"}`)),
		v("CancelWorkItem", d, call("CancelWorkItem", "p#1"), ok(wiJSON)),
		v("WrapWorkItem", d, call("WrapWorkItem", "p#1", js(`{"note":"n"}`)), ok(wiJSON)),
		v("WrapWorkItem empty", d, call("WrapWorkItem", "p#1", js(`{}`)), ok(wiJSON)),
		v("ListWorkItemsRaw", d, call("ListWorkItemsRaw", "p q", "ready", 50), ok(`{"items":[]}`)),
		v("ListWorkItemsRaw unfiltered", d, call("ListWorkItemsRaw", "", "", 0), ok(`{"items":[]}`)),
		v("ListChildren filters by parent", d, call("ListChildren", "wi_parent"), ok(`{"items":[{"id":"a","parent_id":"wi_parent"},{"id":"b","parent_id":"other"},{"id":"c"},{"id":"d","parent_id":"wi_parent"}]}`)),
		v("ListChildren none", d, call("ListChildren", "wi_parent"), ok(`{"items":[{"id":"b","parent_id":"other"}]}`)),
		v("ListWorkItems", d, call("ListWorkItems", js(`{"Project":"p","Status":"running","Bundle":"develop","Parent":"wi_p","Attrs":["landing.state:open","a:b c&d"],"Limit":5,"After":"cur sor"}`)), ok(`{"items":[`+wiJSON+`],"next_cursor":"x"}`)),
		v("ListWorkItemsFilteredRaw", d, call("ListWorkItemsFilteredRaw", js(`{"Status":"ready","Limit":-1}`)), ok(`{"items":[]}`)),
		v("ListWorkItemsFilteredRaw source", d, call("ListWorkItemsFilteredRaw", js(`{"Project":"p","Source":"schedule:integrate"}`)), ok(`{"items":[]}`)),
		v("ListWorkItemSummariesRaw", d, call("ListWorkItemSummariesRaw", js(`{"Project":"p","Attrs":["z:1","a:2"]}`)), ok(`{"items":[]}`)),
		v("ReadyQueueRaw", d, call("ReadyQueueRaw", "p"), ok(`{"items":[]}`)),
		v("AddDependency", d, call("AddDependency", "p#2", "p#3", "blocks"), jsonResp(201, `{"blocked_by":[]}`)),
		v("AddDependency fixes", d, call("AddDependency", "p#2", "p#3", "fixes"), jsonResp(201, `{"blocked_by":[]}`)),
		v("RemoveDependency", d, call("RemoveDependency", "p#2", "p%233", "blocks"), ok(`{}`)),
		v("RemoveDependency follows_up", d, call("RemoveDependency", "p#2", "p#3", "follows_up"), ok(`{}`)),
		v("DependenciesRaw", d, call("DependenciesRaw", "p#3"), ok(`{}`)),
		v("SearchMemories keyword", d, call("SearchMemories", "p", "landing lock", "doc.design", []string{"a", "b c"}, 20, "any", "", "", "step"), ok(`{"items":[]}`)),
		v("SearchMemories browse", d, call("SearchMemories", "p", "", "", nil, 0, "", "updated", "cur", ""), ok(`{"items":[],"total":0}`)),
		v("GetMemory", d, call("GetMemory", "mem/1"), ok(`{"id":"mem_1"}`)),
		v("GetMemoryContent", d, call("GetMemoryContent", "mem 1"), canned{Status: 200, Headers: []pair{{"Content-Type", "text/markdown; charset=utf-8"}}, Body: text("# Title\n\nbody  \n")}),
		v("GetMemoryContent empty", d, call("GetMemoryContent", "mem_1"), canned{Status: 200, Headers: []pair{{"Content-Type", "text/markdown"}}}),
		v("CreateUser", d, call("CreateUser", js(`{"display_name":"Ann","email":"a@x","user_type":"human","role":"writer"}`)), jsonResp(201, `{"id":"usr_2"}`)),
		v("ListUsers", d, call("ListUsers"), ok(`{"items":[]}`)),
		v("GetUser", d, call("GetUser", "usr 2"), ok(`{}`)),
		v("PatchUser", d, call("PatchUser", "usr_2", js(`{"role":"admin"}`)), ok(`{}`)),
		v("SearchUsers", d, call("SearchUsers", "a b&c"), ok(`{"items":[]}`)),
		v("Me", d, call("Me"), ok(`{"id":"usr_1"}`)),
		v("CreateApiKey", d, call("CreateApiKey", js(`{"user_id":"usr_2","name":"ci","project_id":"prj_1"}`)), jsonResp(201, `{"key":"pfk_x"}`)),
		v("CreateApiKey unscoped", d, call("CreateApiKey", js(`{"user_id":"usr_2","project_id":null}`)), jsonResp(201, `{}`)),
		v("ListApiKeys", d, call("ListApiKeys"), ok(`[]`)),
		v("RevokeApiKey", d, call("RevokeApiKey", "key_1"), ok(`{}`)),
		v("CreateProject", d, call("CreateProject", js(`{"name":"p","description":"d","repos":[{"name":"r","url":"https://x/r.git"}]}`)), jsonResp(201, `{}`)),
		v("ListProjects", d, call("ListProjects", false), ok(`[]`)),
		v("ListProjects with deactivated", d, call("ListProjects", true), ok(`[]`)),
		v("GetProject", d, call("GetProject", "p/q"), ok(`{}`)),
		v("PatchProject", d, call("PatchProject", "p", js(`{"description":"","members":[{"user_id":"usr_2","role":"writer"}],"remove_members":[],"repos":null}`)), ok(`{}`)),
		v("PatchProject empty", d, call("PatchProject", "p", js(`{}`)), ok(`{}`)),
		v("DeleteProject dry run", d, call("DeleteProject", "p", true), ok(`{}`)),
		v("DeleteProject", d, call("DeleteProject", "p", false), ok(`{}`)),
		v("DeactivateProject", d, call("DeactivateProject", "p"), ok(`{}`)),
		v("RestoreProject", d, call("RestoreProject", "p"), ok(`{}`)),
		v("Backup", d, call("Backup"), ok(`{"path":"/x"}`)),
		v("ListMachinesRaw", d, call("ListMachinesRaw"), ok(`{"machines":[]}`)),
		v("SessionClaim", d, call("SessionClaim", js(`{"work_item_id":"p#1","session_id":"sess","machine_id":"mach-1"}`)), ok(`{"claim":{"work_item_id":"wi_1","session_fingerprint":"fp","machine_id":"mach-1","bundle_name":"develop","claimed_at":"t"},"work_item":`+wiJSON+`}`)),
		v("SessionAttach", d, call("SessionAttach", "wi_1", js(`{"work_item_id":"wi_1","session_id":"s","machine_id":"m"}`)), ok(`{}`)),
		v("ForceEndSession", d, call("ForceEndSession", "wi_1", "stuck <machine>"), ok(`{}`)),
		v("SessionVerify", d, call("SessionVerify", "wi_1", "sess"), ok(`{"work_item_id":"wi_1","matches":true,"status":"running","clean_pause":false}`)),
		v("SessionEnd", d, call("SessionEnd", "wi_1", js(`{"session_id":"s","status":"paused","clean_pause":true,"head_sha":"abc","attrs":{"z":1,"a":2}}`)), canned{Status: 204}),
		v("ResumeParkedWorkItem", d, call("ResumeParkedWorkItem", "p#1", js(`{"to":"ready"}`)), ok(`{}`)),
		v("ResumeParkedWorkItem to draft", d, call("ResumeParkedWorkItem", "p#1", js(`{"to":"draft","accept_lost_work":true}`)), ok(`{}`)),
		v("TransitionWorkItem", d, call("TransitionWorkItem", "p#1", js(`{"from":"draft","to":"ready","note":"filed"}`)), ok(`{}`)),
		v("RekeyMachine", d, call("RekeyMachine", "mach 1", "cGs="), ok(`{}`)),
		v("SendMessage", d, call("SendMessage", js(`{"to":"usr_2","text":"hi & bye","about_wi":"p#1"}`)), jsonResp(201, `{}`)),
		v("ListConversations", d, call("ListConversations"), ok(`{"items":[]}`)),
		v("GetConversation", d, call("GetConversation", "conv_1"), ok(`{}`)),
		v("CreateGroup", d, call("CreateGroup", js(`{"name":"g","members":null}`)), jsonResp(201, `{}`)),
		v("AddGroupMembers", d, call("AddGroupMembers", "conv_1", []string{"usr_2", "usr_3"}), ok(`{}`)),
		v("AddGroupMembers nil", d, call("AddGroupMembers", "conv_1", nil), ok(`{}`)),
		v("LeaveGroup", d, call("LeaveGroup", "conv_1"), ok(`{}`)),
		v("DeleteGroup", d, call("DeleteGroup", "conv_1"), ok(`{}`)),
		v("ProjectContacts", d, call("ProjectContacts", "p"), ok(`{"contacts":[{"user_id":"usr_2","display_name":"Ann"}]}`)),
		v("ProjectContactsWithCaller", d, call("ProjectContactsWithCaller", "p"), ok(`{"contacts":null}`)),
		v("ListMessages", d, call("ListMessages", "conv_1", 3, 9, 20), ok(`{"items":[]}`)),
		v("ListMessages unbounded", d, call("ListMessages", "conv_1", 0, -1, 0), ok(`{"items":[]}`)),
		v("GetMessage", d, call("GetMessage", "msg_1"), ok(`{}`)),
		v("Acknowledge keeps the body verbatim", d, call("Acknowledge", "conv_1", 7), ok(" {\"seq\": 7}\n")),
		v("Acknowledge empty", d, call("Acknowledge", "conv_1", 7), canned{Status: 204}),
		v("DeliverMessage", d, call("DeliverMessage", "conv_1", 7), canned{Status: 204}),
		v("Forward", d, call("Forward", "POST", "/api/v1/work-items?x=1", []byte(`{"goal":"g"}`), "application/json; charset=utf-8"), jsonResp(201, ` {"id":"wi_1"} `)),
		v("Forward GET empty body", d, call("Forward", "GET", "/api/v1/me", []byte{}, ""), ok(`{}`)),
		v("Forward DELETE nil body", d, call("Forward", "DELETE", "/api/v1/x", nil, ""), canned{Status: 204}),
		v("Forward passes refusals through", d, call("Forward", "GET", "/api/v1/x", nil, ""), jsonResp(404, `{"code":"CORE-404"}`)),
		v("Forward gzip answer", d, call("Forward", "GET", "/api/v1/x", nil, ""), canned{Status: 200, Headers: []pair{{"Content-Type", "application/json"}, {"Content-Encoding", "gzip"}}, Body: gz(`{"a":1}`)}),
		v("Forward two content types", d, call("Forward", "GET", "/api/v1/x", nil, ""), canned{Status: 200, Headers: []pair{{"Content-Type", "text/plain"}, {"Content-Type", "text/html"}}, Body: text("x")}),
		v("Forward redirect", d, call("Forward", "POST", "/api/v1/x", []byte("raw"), "text/plain"), redirect(307, "/next"), ok(`{}`)),
		v("Forward bad escape", d, call("Forward", "GET", "/api/v1/%zz", nil, "")),
	}
}

func urlVectors() ([]urlVec, []valuesVec) {
	var out []urlVec
	for _, in := range []string{
		"", "abc", "task#1", "workbench%231", "a b", "a+b", "a%2Bb", "a/b", "a;b,c?d", "a:b@c$d&e=f", "~-_.", "!*'()",
		"%", "%z", "%zz", "%2", "%2g", "%25", "%ff%FE", "%E4%B8%AD", "中文", "😀", "\x7f", "\x00", "a%20b+c", "[]{}|\\^`\"<>",
		"é%C3%A9", "100%", "%%31",
	} {
		v := urlVec{In: in, PathEscape: url.PathEscape(in), QueryEscape: url.QueryEscape(in)}
		if s, err := url.PathUnescape(in); err == nil {
			b := base64.StdEncoding.EncodeToString([]byte(s))
			v.PathUnescape = &b
		}
		if s, err := url.QueryUnescape(in); err == nil {
			b := base64.StdEncoding.EncodeToString([]byte(s))
			v.QueryUnescape = &b
		}
		out = append(out, v)
	}
	var vals []valuesVec
	for _, ps := range [][]pair{
		nil,
		{{"b", "2"}, {"a", "1"}, {"b", "1"}},
		{{"q", "a b&c=d"}, {"é", "ü"}, {"", "empty key"}, {"k", ""}},
		{{"attr", "z"}, {"Attr", "y"}, {"attr", "a"}, {"_", "+"}},
	} {
		q := url.Values{}
		for _, p := range ps {
			q.Add(p[0], p[1])
		}
		vals = append(vals, valuesVec{Pairs: ps, Encode: q.Encode()})
	}
	return out, vals
}

func durationVectors() []durationVec {
	var out []durationVec
	for _, ns := range []int64{
		0, 1, 999, 1000, 1500, 999999, 1000000, 1500000, 999999999, 1000000000, 1500000000, 25000000000,
		59999999999, 60000000000, 90000000000, 3600000000000, 3661001000000, 86400000000000, -1, -1500, -25000000000,
		9223372036854775807, -9223372036854775808, 100000000, 1000000001, 3599999999999,
	} {
		out = append(out, durationVec{Ns: ns, Want: time.Duration(ns).String()})
	}
	return out
}

func journalVectors(t *testing.T) []journalVec {
	e := func(id, kind, key, wi, cycle string) *aihubclient.LeaseJournalEntry {
		return &aihubclient.LeaseJournalEntry{RequestID: id, Kind: kind, Key: key, WorkItem: wi, Cycle: cycle}
	}
	b := func(s string) *body { v := text(s); return &v }
	type op struct {
		op    string
		entry *aihubclient.LeaseJournalEntry
		id    string
	}
	var out []journalVec
	for _, c := range []struct {
		name    string
		initial *body
		ops     []op
	}{
		{"fresh", nil, []op{
			{"entries", nil, ""},
			{"add", e("req_1", "landing", "polyforge@main", "wi_1", "c1"), ""},
			{"add", e("req_2", "landing", "k <&>", "wi_2", ""), ""},
			{"add", e("req_1", "landing", "polyforge@main", "wi_1", "c2"), ""},
			{"remove", nil, "req_2"},
			{"remove", nil, "unknown"},
			{"add", e("  ", "landing", "k", "wi", ""), ""},
			{"add", e("", "landing", "k", "wi", ""), ""},
			{"remove", nil, "req_1"},
		}},
		{"empty file", b(""), []op{{"entries", nil, ""}, {"add", e("r", "k", "k", "w", ""), ""}}},
		{"whitespace file", b(" \n\t"), []op{{"entries", nil, ""}, {"remove", nil, "x"}}},
		{"null file", b("null"), []op{{"entries", nil, ""}, {"add", e("r", "k", "k", "w", ""), ""}}},
		{"corrupt file", b("[{"), []op{{"entries", nil, ""}, {"add", e("r", "k", "k", "w", ""), ""}, {"remove", nil, "r"}}},
		{"foreign shape", b(`{"a":1}`), []op{{"entries", nil, ""}}},
		{"existing compact", b(`[{"request_id":"r1","kind":"k","key":"x","work_item":"w","extra":1}]`), []op{{"entries", nil, ""}, {"add", e("r2", "k", "y", "w", "c"), ""}}},
	} {
		dir := t.TempDir()
		path := filepath.Join(dir, "sub", "lease-journal.json")
		if c.initial != nil {
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, c.initial.bytes(), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		j := aihubclient.NewLeaseJournal(path)
		v := journalVec{Name: c.name, Initial: c.initial}
		for _, o := range c.ops {
			var err error
			switch o.op {
			case "add":
				err = j.Add(*o.entry)
			case "remove":
				err = j.Remove(o.id)
			}
			jo := journalOp{Op: o.op, Entry: o.entry, ID: o.id, Err: err != nil}
			if raw, rerr := os.ReadFile(path); rerr == nil {
				bb := mkBody(raw)
				jo.After = &bb
			}
			entries, eerr := j.Entries()
			if eerr != nil {
				jo.Entries = "error"
			} else {
				m, _ := json.Marshal(entries)
				jo.Entries = string(m)
			}
			v.Ops = append(v.Ops, jo)
		}
		out = append(out, v)
	}
	return out
}

func newClient(cfg clientCfg, origin string) *aihubclient.Client {
	c := aihubclient.New(origin+cfg.BasePath, cfg.APIKey)
	if len(cfg.Header) > 0 {
		c.Header = http.Header{}
		for _, h := range cfg.Header {
			c.Header.Add(h[0], h[1])
		}
	}
	if cfg.SeedHex != "" {
		seed, err := hex.DecodeString(cfg.SeedHex)
		if err != nil {
			panic(err)
		}
		c.SetMachineIdentity(cfg.MachineID, ed25519.NewKeyFromSeed(seed))
	} else {
		c.MachineID = cfg.MachineID
	}
	return c
}

// normalize masks what differs on every run: the signing clock, the
// signing nonce, the signature over them and the lease nonce.
var (
	reTS       = regexp.MustCompile(`("x-pf-timestamp",\s*)"[0-9]+"`)
	reSig      = regexp.MustCompile(`("x-pf-signature",\s*)"[0-9a-f]+"`)
	reSigNonce = regexp.MustCompile(`("x-pf-nonce",\s*)"[0-9a-f]{32}"`)
	reNonce    = regexp.MustCompile(`(\\"nonce\\":\\")[0-9a-f]{32}`)
)

func normalize(b []byte) []byte {
	b = reTS.ReplaceAll(b, []byte(`$1"<ts>"`))
	b = reSig.ReplaceAll(b, []byte(`$1"<sig>"`))
	b = reSigNonce.ReplaceAll(b, []byte(`$1"<nonce>"`))
	return reNonce.ReplaceAll(b, []byte(`${1}<nonce>`))
}

func TestAihubClientVectorsAreCurrent(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	cap := &capture{origin: "http://" + ln.Addr().String()}
	cap.originAlt = strings.Replace(cap.origin, "127.0.0.1", "localhost", 1)
	go cap.serve(ln)

	f := file{Comment: "the frozen Go AIHub client (conformance/go/oracle/aihubclient) against canned answers: the requests it sent and the results it made; {{origin}} is the capture server; " + regen}
	for _, v := range vectors() {
		cap.mu.Lock()
		cap.queue = append([]canned(nil), v.Responses...)
		cap.got = nil
		cap.mu.Unlock()
		c := newClient(v.Client, cap.origin)
		for _, cl := range v.Calls {
			v.Results = append(v.Results, Invoke(c, cl))
		}
		cap.mu.Lock()
		v.Requests = cap.got
		left := len(cap.queue)
		cap.mu.Unlock()
		if left != 0 {
			t.Fatalf("%s: %d canned responses left over", v.Name, left)
		}
		if v.Requests == nil {
			v.Requests = []recorded{}
		}
		f.Vectors = append(f.Vectors, v)
	}
	f.URL, f.Values = urlVectors()
	f.Durations = durationVectors()
	f.Journal = journalVectors(t)

	want, err := json.MarshalIndent(f, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	want = append(want, '\n')
	if os.Getenv("PF_WRITE_B3_VECTORS") == "1" {
		if err := os.WriteFile(vecPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(vecPath)
	if err != nil {
		t.Fatalf("%v (write it: %s)", err, regen)
	}
	if !bytes.Equal(normalize(got), normalize(want)) {
		t.Fatalf("conformance/tables/aihubclient-vectors.json is stale: run %s", regen)
	}
}
