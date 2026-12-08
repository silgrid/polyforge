package server

// feedback_test.go — the feedback intake: closed unless enabled; an
// install-signed report files a draft work item (source human, label
// feedback, attrs.feedback) by the built-in reporter; a resend answers the
// first acceptance; the same signature while open becomes a comment, a
// canceled one or another version files anew; the install reads only its
// own reports' states; the bounds (signature, replay, rate limits, size,
// secret scan) refuse before anything is stored.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

type fbInstall struct {
	pub  ed25519.PublicKey
	priv ed25519.PrivateKey
	id   string
}

func newFBInstall(t *testing.T) fbInstall {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return fbInstall{pub: pub, priv: priv, id: FeedbackInstallID(pub)}
}

// send performs one install-signed request; forwarded, when set, rides
// X-Forwarded-For.
func (e *srvEnv) fbSend(t *testing.T, in fbInstall, method string, body any, forwarded string) (int, []byte) {
	t.Helper()
	var raw []byte
	if body != nil {
		var err error
		if raw, err = json.Marshal(body); err != nil {
			t.Fatal(err)
		}
	}
	const path = "/api/v1/feedback"
	req, err := http.NewRequest(method, e.ts.URL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	ts, nonce := time.Now().Unix(), machinesign.NewNonce()
	req.Header.Set(api.HeaderInstallKey, base64.StdEncoding.EncodeToString(in.pub))
	req.Header.Set(machinesign.HeaderTimestamp, strconv.FormatInt(ts, 10))
	req.Header.Set(machinesign.HeaderNonce, nonce)
	req.Header.Set(machinesign.HeaderSignature, machinesign.Sign(in.priv, method, path, raw, ts, in.id, nonce))
	if forwarded != "" {
		req.Header.Set("X-Forwarded-For", forwarded)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var buf bytes.Buffer
	_, _ = buf.ReadFrom(resp.Body)
	return resp.StatusCode, buf.Bytes()
}

func fbReport(id, code, pf string) api.FeedbackSubmit {
	return api.FeedbackSubmit{
		ID: id, Summary: "The step card stays red\nafter a retry", Expected: "it turns green",
		ErrorCode: code, Versions: map[string]string{"pf": pf, "client": "1.2.3"},
		Context: []api.FeedbackItem{{ID: "log-tail", Label: "Log tail", Content: "line 1\n```\nline 2"}},
	}
}

func newFBEnv(t *testing.T) *srvEnv {
	t.Helper()
	e := newSrvEnv(t)
	if err := e.srv.EnableFeedback("alpha"); err != nil {
		t.Fatal(err)
	}
	return e
}

func fbCode(t *testing.T, body []byte) (string, string) {
	t.Helper()
	return reasonOf(body)
}

func TestFeedbackIntakeIsClosedUnlessEnabled(t *testing.T) {
	e := newSrvEnv(t)
	in := newFBInstall(t)
	for _, m := range []string{"POST", "GET"} {
		code, body := e.fbSend(t, in, m, fbReport("r1", "", ""), "")
		if code != http.StatusNotFound || bytes.HasPrefix(bytes.TrimSpace(body), []byte("{")) {
			t.Fatalf("%s on a closed intake: %d %s, want the router's plain 404", m, code, body)
		}
	}
	if err := e.srv.EnableFeedback("nope"); err == nil {
		t.Fatal("enabling the intake on a missing project succeeded")
	}
}

func TestFeedbackFilesADraftWorkItemAndAnswersAResend(t *testing.T) {
	e := newFBEnv(t)
	in := newFBInstall(t)
	var acc api.FeedbackAccepted
	code, body := e.fbSend(t, in, "POST", fbReport("r1", "STEP-FAILED", "0.3.0-rc.3"), "")
	if code != http.StatusCreated || json.Unmarshal(body, &acc) != nil || acc.Merged || !strings.HasPrefix(acc.WorkItemSlug, "alpha#") {
		t.Fatalf("first report: %d %s", code, body)
	}
	var wi api.WorkItem
	if code, body := e.do(t, "GET", "/api/v1/work-items/"+e.fbWI(t, acc.WorkItemSlug), e.key, nil, &wi); code != http.StatusOK {
		t.Fatalf("read the filed work item: %d %s", code, body)
	}
	fb, _ := wi.Attrs[api.FeedbackAttrsKey].(map[string]any)
	if wi.Status != api.StatusDraft || wi.Source != api.SourceHuman || len(wi.Labels) != 1 || wi.Labels[0] != api.FeedbackLabel ||
		wi.Reporter != api.FeedbackReporterID || fb["install"] != in.id || fb["sig"] != "STEP-FAILED@0.3.0-rc.3" || fb["feedback_id"] != acc.FeedbackID {
		t.Fatalf("the filed work item: %+v", wi)
	}
	content := ""
	if wi.Content != nil {
		content = *wi.Content
	}
	for _, want := range []string{"The step card stays red", "it turns green", "Log tail", "````text\nline 1\n```\nline 2\n````", "- pf: 0.3.0-rc.3"} {
		if !strings.Contains(content, want) {
			t.Fatalf("content lacks %q:\n%s", want, content)
		}
	}
	var again api.FeedbackAccepted
	code, body = e.fbSend(t, in, "POST", fbReport("r1", "STEP-FAILED", "0.3.0-rc.3"), "")
	if code != http.StatusCreated || json.Unmarshal(body, &again) != nil || again != acc {
		t.Fatalf("a resend of r1: %d %s, want %+v", code, body, acc)
	}
	var n int
	if err := e.db.QueryRow(`SELECT COUNT(*) FROM work_items`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("work items after the resend: %d %v", n, err)
	}
}

func TestFeedbackSameSignatureMergesWhileOpen(t *testing.T) {
	e := newFBEnv(t)
	a, b := newFBInstall(t), newFBInstall(t)
	var first, second, other, anon, afterCancel api.FeedbackAccepted
	post := func(in fbInstall, rep api.FeedbackSubmit, out *api.FeedbackAccepted) {
		t.Helper()
		code, body := e.fbSend(t, in, "POST", rep, "")
		if code != http.StatusCreated || json.Unmarshal(body, out) != nil {
			t.Fatalf("report %s: %d %s", rep.ID, code, body)
		}
	}
	post(a, fbReport("r1", "E1", "0.3.0"), &first)
	post(b, fbReport("r1", "E1", "0.3.0"), &second)
	if !second.Merged || second.WorkItemSlug != first.WorkItemSlug {
		t.Fatalf("the same signature from another install: %+v, want merged into %s", second, first.WorkItemSlug)
	}
	comments, err := e.srv.WIs.Comments(e.fbWI(t, first.WorkItemSlug))
	if err != nil || len(comments) != 1 || comments[0].Author != api.FeedbackReporterID || !strings.Contains(comments[0].Body, second.FeedbackID) {
		t.Fatalf("the merge comment: %+v %v", comments, err)
	}
	post(a, fbReport("r2", "E1", "0.3.1"), &other)
	post(a, fbReport("r3", "", "0.3.0"), &anon)
	if other.Merged || anon.Merged || other.WorkItemSlug == first.WorkItemSlug || anon.WorkItemSlug == first.WorkItemSlug {
		t.Fatalf("another version or no error code merged: %+v %+v", other, anon)
	}
	if _, err := e.srv.WIs.Cancel(first.WorkItemSlug, e.adminID, api.CancelRequest{Reason: "works as designed\nmore"}); err != nil {
		t.Fatal(err)
	}
	post(b, fbReport("r2", "E1", "0.3.0"), &afterCancel)
	if afterCancel.Merged || afterCancel.WorkItemSlug == first.WorkItemSlug {
		t.Fatalf("the same signature after its work item was canceled: %+v, want a new work item", afterCancel)
	}

	var list api.FeedbackStatusList
	code, body := e.fbSend(t, b, "GET", nil, "")
	if code != http.StatusOK || json.Unmarshal(body, &list) != nil || len(list.Reports) != 2 {
		t.Fatalf("b's reports: %d %s", code, body)
	}
	if strings.Contains(string(body), "stays red") || strings.Contains(string(body), a.id) {
		t.Fatalf("the status list carries content or another install: %s", body)
	}
	byClient := map[string]api.FeedbackStatus{}
	for _, r := range list.Reports {
		byClient[r.ClientID] = r
	}
	if byClient["r1"].State != api.FeedbackStateWontfix || byClient["r1"].Reason != "works as designed" ||
		byClient["r2"].State != api.FeedbackStateReceived {
		t.Fatalf("b's states: %+v", list.Reports)
	}
	if _, err := e.db.Exec(`UPDATE work_items SET status='done', milestone='rc.4' WHERE id=?1`, e.fbWI(t, afterCancel.WorkItemSlug)); err != nil {
		t.Fatal(err)
	}
	if _, err := e.db.Exec(`UPDATE work_items SET status='running' WHERE id=?1`, e.fbWI(t, other.WorkItemSlug)); err != nil {
		t.Fatal(err)
	}
	e.fbSend(t, b, "GET", nil, "")
	_, body = e.fbSend(t, b, "GET", nil, "")
	_ = json.Unmarshal(body, &list)
	for _, r := range list.Reports {
		if r.ClientID == "r2" && (r.State != api.FeedbackStateFixed || r.FixedIn != "rc.4") {
			t.Fatalf("a done report: %+v", r)
		}
	}
	_, body = e.fbSend(t, a, "GET", nil, "")
	_ = json.Unmarshal(body, &list)
	states := map[string]string{}
	for _, r := range list.Reports {
		states[r.ClientID] = r.State
	}
	if len(list.Reports) != 3 || states["r2"] != api.FeedbackStateFixing || states["r1"] != api.FeedbackStateWontfix {
		t.Fatalf("a's states: %+v", list.Reports)
	}
}

func (e *srvEnv) fbWI(t *testing.T, slug string) string {
	t.Helper()
	id, err := e.srv.WIs.Resolve(slug)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestFeedbackRefusesBeforeStoring(t *testing.T) {
	e := newFBEnv(t)
	in := newFBInstall(t)
	stored := func() int {
		var n int
		if err := e.db.QueryRow(`SELECT (SELECT COUNT(*) FROM work_items) + (SELECT COUNT(*) FROM feedback_reports) + (SELECT COUNT(*) FROM feedback_installs)`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}

	// unsigned, a bad signature, a replay
	if code, body := e.doRaw(t, "POST", "/api/v1/feedback", "", fbReport("u", "", ""), nil); code != http.StatusUnauthorized {
		t.Fatalf("unsigned: %d %s", code, body)
	}
	other := newFBInstall(t)
	forged := fbInstall{pub: in.pub, priv: other.priv, id: in.id}
	if code, body := e.fbSend(t, forged, "POST", fbReport("f", "", ""), ""); code != http.StatusUnauthorized {
		t.Fatalf("signed by another key: %d %s", code, body)
	}

	// a secret, an oversized text, a bad shape
	rep := fbReport("s1", "", "")
	rep.Context[0].Content = "token pf_" + strings.Repeat("a", 40) + " and " + strings.Repeat("ab", 32)
	code, body := e.fbSend(t, in, "POST", rep, "")
	if c, _ := fbCode(t, body); code != 422 || c != api.ErrCoreSecret {
		t.Fatalf("a secret-shaped context item: %d %s", code, body)
	}
	rep = fbReport("big", "", "")
	rep.Context[0].Content = strings.Repeat("x", core.MaxFeedbackTextBytes)
	code, body = e.fbSend(t, in, "POST", rep, "")
	if c, _ := fbCode(t, body); c != api.ErrCoreTooLarge {
		t.Fatalf("an oversized report: %d %s", code, body)
	}
	if n := stored(); n != 0 {
		t.Fatalf("a refused report stored %d rows", n)
	}

	// the install's 3 per 10 minutes (the refused ones above counted)
	fresh := newFBInstall(t)
	for i := 0; i < 3; i++ {
		if code, body := e.fbSend(t, fresh, "POST", fbReport("ok"+strconv.Itoa(i), "", ""), ""); code != http.StatusCreated {
			t.Fatalf("report %d: %d %s", i, code, body)
		}
	}
	code, body = e.fbSend(t, fresh, "POST", fbReport("ok3", "", ""), "")
	if c, reason := fbCode(t, body); code != http.StatusTooManyRequests || c != api.ErrCoreTooMany || reason != "FEEDBACK_RATE_LIMIT" {
		t.Fatalf("a fourth report in ten minutes: %d %s", code, body)
	}
	if code, _ := e.fbSend(t, fresh, "GET", nil, ""); code != http.StatusOK {
		t.Fatalf("the status read is not rate limited by the submit bound: %d", code)
	}
}

func TestFeedbackScreenshotReadsOnlyForAReader(t *testing.T) {
	e := newFBEnv(t)
	in := newFBInstall(t)
	rep := fbReport("shot", "", "")
	png := []byte("\x89PNG\r\n\x1a\nfake")
	rep.Screenshot = &api.FeedbackScreenshot{Type: "image/png", Data: base64.StdEncoding.EncodeToString(png)}
	var acc api.FeedbackAccepted
	code, body := e.fbSend(t, in, "POST", rep, "")
	if code != http.StatusCreated || json.Unmarshal(body, &acc) != nil {
		t.Fatalf("a report with a screenshot: %d %s", code, body)
	}
	path := "/api/v1/feedback/" + acc.FeedbackID + "/screenshot"
	code, got := e.doRaw(t, "GET", path, e.key, nil, nil)
	if code != http.StatusOK || !bytes.Equal(got, png) {
		t.Fatalf("an admin reads the screenshot: %d %q", code, got)
	}
	u, err := e.admin.CreateUser("outsider", "o@example.com", "writer", "human")
	if err != nil {
		t.Fatal(err)
	}
	k, err := e.admin.CreateAPIKey(u.ID, "o", "")
	if err != nil {
		t.Fatal(err)
	}
	if code, _ := e.doRaw(t, "GET", path, k.Plain, nil, nil); code == http.StatusOK {
		t.Fatal("a non-member read the screenshot")
	}
	if code, _ := e.doRaw(t, "GET", path, "", nil, nil); code != http.StatusUnauthorized {
		t.Fatalf("an anonymous screenshot read: %d", code)
	}
}

func TestFeedbackLimiterBounds(t *testing.T) {
	l := newFBLimiter()
	now := time.Now()
	for i := 0; i < 20; i++ {
		at := now.Add(time.Duration(i) * 11 * time.Minute)
		if err := l.admit(at, "i1", "ip1"); err != nil {
			t.Fatalf("report %d spaced 11 min apart: %v", i, err)
		}
	}
	if err := l.admit(now.Add(20*11*time.Minute), "i1", "ip1"); err == nil {
		t.Fatal("a 21st report within a day was admitted")
	}
	for i := 0; i < 30; i++ {
		if err := l.admit(now, "other"+strconv.Itoa(i), "ip1"); err != nil {
			t.Fatalf("install %d from the address: %v", i, err)
		}
	}
	if err := l.admit(now, "one-more", "ip1"); err == nil {
		t.Fatal("a 51st report from one address within a day was admitted")
	}
	g := newFBLimiter()
	for i := 0; i < 1000; i++ {
		if err := g.admit(now, "g"+strconv.Itoa(i), "ip"+strconv.Itoa(i)); err != nil {
			t.Fatalf("global %d: %v", i, err)
		}
	}
	if err := g.admit(now, "g-last", "ip-last"); err == nil {
		t.Fatal("the 1001st report of the day was admitted")
	}
	g.sweep(now.Add(25 * time.Hour))
	if len(g.installs) != 0 || len(g.ips) != 0 || len(g.global) != 0 {
		t.Fatalf("a sweep a day later kept %d installs, %d addresses, %d stamps", len(g.installs), len(g.ips), len(g.global))
	}
}

func TestFeedbackClientIPBelievesOnlyAPrivatePeer(t *testing.T) {
	for _, c := range []struct{ remote, xff, want string }{
		{"203.0.113.9:5000", "198.51.100.1", "203.0.113.9"},
		{"172.18.0.2:5000", "198.51.100.1, 198.51.100.7", "198.51.100.7"},
		{"127.0.0.1:5000", "", "127.0.0.1"},
		{"10.0.0.3:5000", "garbage", "10.0.0.3"},
	} {
		r, _ := http.NewRequest("POST", "/", nil)
		r.RemoteAddr = c.remote
		if c.xff != "" {
			r.Header.Set("X-Forwarded-For", c.xff)
		}
		if got := clientIP(r); got != c.want {
			t.Fatalf("clientIP(%s, %q) = %s, want %s", c.remote, c.xff, got, c.want)
		}
	}
}
