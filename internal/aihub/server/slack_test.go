package server

// carries: internal/aihub/server/slack.go, internal/aihub/slack/*, internal/aihub/core/slack.go

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/slack/slacktest"
	"github.com/silgrid/polyforge/internal/common/api"
)

type slackEnv struct {
	*srvEnv
	fake  *slacktest.Fake
	later atomic.Int64
}

const (
	botToken = "xoxb-secret-bot"
	appToken = "xapp-secret-app"
)

// newSlackEnv is an AIHub beside a Slack of workspace T1. run is what of it runs in the background.
func newSlackEnv(t *testing.T, run func(*Server, context.Context)) *slackEnv {
	t.Helper()
	e := &slackEnv{srvEnv: newSrvEnv(t), fake: slacktest.New(t)}
	e.fake.Team(botToken, "T1", "B1")
	e.srv.slack.url = e.fake.URL
	e.srv.slack.now = func() time.Time { return time.Now().Add(time.Duration(e.later.Load())) }
	ctx, stop := context.WithCancel(context.Background())
	var running sync.WaitGroup
	running.Go(func() { run(e.srv, ctx) })
	t.Cleanup(func() { stop(); running.Wait() })
	return e
}

func (e *slackEnv) call(t *testing.T, want int, method, path, key string, body, out any) string {
	t.Helper()
	code, raw := e.do(t, method, path, key, body, out)
	if code != want {
		t.Fatalf("%s %s: %d %s, want %d", method, path, code, raw, want)
	}
	return string(raw)
}

func (e *slackEnv) connect(t *testing.T) {
	t.Helper()
	n := e.fake.Opened()
	e.call(t, 200, "PUT", "/api/v1/slack", e.key, api.SlackTokens{BotToken: botToken, AppToken: appToken}, nil)
	e.fake.Connected(n + 1)
	e.fake.Until("online", func() bool { return e.status(t, e.key).Online })
}

func (e *slackEnv) status(t *testing.T, key string) (out api.SlackStatus) {
	t.Helper()
	e.call(t, 200, "GET", "/api/v1/slack", key, nil, &out)
	return out
}

func (e *slackEnv) code(t *testing.T, key string) string {
	t.Helper()
	var out api.SlackCode
	e.call(t, 200, "POST", "/api/v1/slack/bind", key, nil, &out)
	return out.Code
}

func (e *slackEnv) bind(t *testing.T, key, slackUser string) {
	t.Helper()
	if said := e.fake.Command(slackUser, e.code(t, key)); !strings.Contains(said, "已绑定到") {
		t.Fatalf("binding %s: %q", slackUser, said)
	}
}

// said is what the app wrote in the private chat of slackUser.
func (e *slackEnv) said(slackUser string) (texts []string) {
	for _, p := range e.fake.Posts() {
		if p.Channel == "D"+slackUser {
			texts = append(texts, p.Text)
		}
	}
	return texts
}

func (e *slackEnv) hears(t *testing.T, slackUser, want string, n int) {
	t.Helper()
	e.fake.Until("the answer to "+slackUser, func() bool { return len(e.said(slackUser)) >= n })
	if got := e.said(slackUser); len(got) != n || !strings.Contains(got[n-1], want) {
		t.Fatalf("%s heard %q, want %d ending in %q", slackUser, got, n, want)
	}
}

func TestSlackBindCode(t *testing.T) {
	e := newSlackEnv(t, (*Server).RunSlack)
	_, zhang := memberUser(t, e.srvEnv, "张三", "writer")
	e.connect(t)
	code := e.code(t, zhang)
	if len(code) != 6 {
		t.Fatalf("the code is %q", code)
	}
	if said := e.fake.Command("U1", " "+code+" "); said != "已绑定到 张三。" {
		t.Fatalf("Slack answers %q", said)
	}
	if !e.status(t, zhang).Bound || e.status(t, e.key).Bound {
		t.Fatal("bound to somebody else than who asked for the code")
	}
	e.hears(t, "U1", "已接好。", 1)
	e.call(t, 200, "DELETE", "/api/v1/slack/bind", zhang, nil, nil)
	if e.status(t, zhang).Bound {
		t.Fatal("still bound")
	}
}

func TestSlackBindBadCode(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	_, zhang := memberUser(t, e.srvEnv, "zhang", "writer")
	e.connect(t)
	refused := func(name, user, code string) {
		t.Helper()
		if said := e.fake.Command(user, code); !strings.HasPrefix(said, "码不对或过期了") {
			t.Fatalf("a %s code: %q", name, said)
		}
	}
	refused("wrong", "U1", "12")
	refused("missing", "U1", "")
	late := e.code(t, zhang)
	e.later.Add(int64(slackCodeTTL))
	refused("late", "U1", late)
	if e.status(t, zhang).Bound {
		t.Fatal("a refused code bound")
	}
	used := e.code(t, zhang)
	if said := e.fake.Command("U1", used); !strings.Contains(said, "已绑定到") {
		t.Fatalf("a good code: %q", said)
	}
	refused("used", "U2", used)
}

func TestSlackBindTwoCodes(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	_, zhang := memberUser(t, e.srvEnv, "zhang", "writer")
	_, li := memberUser(t, e.srvEnv, "li", "writer")
	e.connect(t)
	seen := map[string]bool{}
	for range 200 {
		for _, key := range []string{zhang, li} {
			code := e.code(t, key)
			if seen[code] {
				t.Fatalf("%s was given twice while in use", code)
			}
			seen[code] = true
		}
	}
	a, b := e.code(t, zhang), e.code(t, li)
	if said := e.fake.Command("U2", b); said != "已绑定到 li。" {
		t.Fatalf("li's code: %q", said)
	}
	if said := e.fake.Command("U1", a); said != "已绑定到 zhang。" {
		t.Fatalf("zhang's code: %q", said)
	}
}

func TestSlackBindOneAccount(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	_, zhang := memberUser(t, e.srvEnv, "zhang", "writer")
	_, li := memberUser(t, e.srvEnv, "li", "writer")
	e.connect(t)
	e.bind(t, zhang, "U1")
	code := e.code(t, li)
	if said := e.fake.Command("U1", code); !strings.Contains(said, "先在那个账号里解绑") {
		t.Fatalf("the second user: %q", said)
	}
	if e.status(t, li).Bound || !e.status(t, zhang).Bound {
		t.Fatal("the account moved")
	}
	e.call(t, 200, "DELETE", "/api/v1/slack/bind", zhang, nil, nil)
	if said := e.fake.Command("U1", code); said != "已绑定到 li。" {
		t.Fatalf("once unbound: %q", said)
	}
}

func TestSlackSettingsAdminOnly(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	_, member := memberUser(t, e.srvEnv, "member", "maintainer")
	e.call(t, http.StatusForbidden, "PUT", "/api/v1/slack", member, api.SlackTokens{BotToken: botToken, AppToken: appToken}, nil)
	e.connect(t)
	e.call(t, http.StatusForbidden, "DELETE", "/api/v1/slack", member, nil, nil)
	e.call(t, http.StatusUnauthorized, "GET", "/api/v1/slack", "", nil, nil)
	if got := e.status(t, member); got != (api.SlackStatus{Connected: true, Workspace: "Team T1", Online: true}) {
		t.Fatalf("a member sees %+v", got)
	}
}

func TestSlackSettingsTokenHidden(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	e := newSlackEnv(t, (*Server).receiveSlack)
	var answers []string
	tokens := api.SlackTokens{BotToken: "xoxb-secret-other", AppToken: appToken}
	refused := e.call(t, http.StatusBadRequest, "PUT", "/api/v1/slack", e.key, tokens, nil)
	if !strings.Contains(refused, "Bot Token 不对（invalid_auth）") {
		t.Fatalf("a wrong bot token: %s", refused)
	}
	e.fake.Refuse("apps.connections.open", "not_allowed_token_type")
	tokens.BotToken = botToken
	answers = append(answers, refused, e.call(t, 200, "PUT", "/api/v1/slack", e.key, tokens, nil))
	e.fake.Until("the reason", func() bool { return e.status(t, e.key).Reason != "" })
	shown := e.call(t, 200, "GET", "/api/v1/slack", e.key, nil, nil)
	if !strings.Contains(shown, "App Token 不对（not_allowed_token_type）") {
		t.Fatalf("a wrong app token: %s", shown)
	}
	e.fake.Refuse("apps.connections.open", "")
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.fake.Refuse("U1", "channel_not_found")
	e.srv.sendSlack(t.Context())
	answers = append(answers, shown, e.call(t, 200, "GET", "/api/v1/slack", e.key, nil, nil), logged.String())
	if !strings.Contains(logged.String(), "channel_not_found") {
		t.Fatalf("a failed post is not logged: %s", logged.String())
	}
	if all := strings.Join(answers, "\n"); strings.Contains(all, "secret") || strings.Contains(all, "one-time-ticket") {
		t.Fatalf("a token shows in\n%s", all)
	}
	if fi, err := os.Stat(filepath.Join(e.dataDir, SlackFile)); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("the token file: %v %v", fi, err)
	}
}

func TestSlackSettingsReplace(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.fake.Team("xoxb-new", "T1", "B1")
	e.call(t, 200, "PUT", "/api/v1/slack", e.key, api.SlackTokens{BotToken: "xoxb-new", AppToken: appToken}, nil)
	e.fake.Connected(2)
	if got := e.status(t, e.key); !got.Bound {
		t.Fatalf("after new tokens of the same workspace: %+v", got)
	}
	e.srv.sendSlack(t.Context())
	if posts := e.fake.Posts(); len(posts) != 1 || posts[0].Token != "xoxb-new" {
		t.Fatalf("sent with %+v", posts)
	}
}

func TestSlackSettingsOtherApp(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.srv.sendSlack(t.Context())
	e.hears(t, "U1", "已接好。", 1)
	e.connect(t)
	e.srv.sendSlack(t.Context())
	e.hears(t, "U1", "已接好。", 1)
	replaced := api.SlackTokens{BotToken: "xoxb-again", AppToken: appToken}
	e.fake.Team(replaced.BotToken, "T1", "B9")
	e.call(t, 200, "PUT", "/api/v1/slack", e.key, replaced, nil)
	e.srv.sendSlack(t.Context())
	e.hears(t, "U1", "已接好。", 2)
	if err := os.Remove(filepath.Join(e.dataDir, SlackFile)); err != nil {
		t.Fatal(err)
	}
	e.call(t, 200, "PUT", "/api/v1/slack", e.key, replaced, nil)
	e.srv.sendSlack(t.Context())
	e.hears(t, "U1", "已接好。", 3)
}

func TestSlackSettingsOtherWorkspace(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.fake.Team("xoxb-theirs", "T2", "B2")
	e.call(t, 200, "PUT", "/api/v1/slack", e.key, api.SlackTokens{BotToken: "xoxb-theirs", AppToken: appToken}, nil)
	if got := e.status(t, e.key); got.Bound || got.Workspace != "Team T2" {
		t.Fatalf("after another workspace's tokens: %+v", got)
	}
}

func TestSlackSettingsDisconnect(t *testing.T) {
	e := newSlackEnv(t, (*Server).RunSlack)
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.call(t, 200, "DELETE", "/api/v1/slack", e.key, nil, nil)
	if got := e.status(t, e.key); got != (api.SlackStatus{}) {
		t.Fatalf("after disconnecting: %+v", got)
	}
	if _, err := os.Stat(filepath.Join(e.dataDir, SlackFile)); !os.IsNotExist(err) {
		t.Fatalf("the token file: %v", err)
	}
	e.fake.Until("the connection closes", func() bool { return e.fake.Open() == 0 })
	e.connect(t)
	if n := e.fake.Opened(); n != 2 || e.status(t, e.key).Bound {
		t.Fatalf("%d connections, want none between the two; bound %v", n, e.status(t, e.key).Bound)
	}
}

func TestSlackSettingsMissing(t *testing.T) {
	e := newSlackEnv(t, (*Server).RunSlack)
	if got := e.status(t, e.key); got != (api.SlackStatus{}) {
		t.Fatalf("without tokens: %+v", got)
	}
	e.call(t, 200, "DELETE", "/api/v1/slack", e.key, nil, nil)
}

func TestSlackInUnbound(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	e.fake.Type("U9", "hello", nil)
	e.hears(t, "U9", "请先在 Polyforge 的设置里绑定 Slack", 1)
	e.fake.Type("U9", "hello again", map[string]any{"thread_ts": "17.1"})
	e.hears(t, "U9", "请先在 Polyforge 的设置里绑定 Slack", 2)
	e.fake.Click("U9", "17.1", "1:0")
	e.hears(t, "U9", "请先在 Polyforge 的设置里绑定 Slack", 3)
	if p := e.fake.Posts(); p[0].Thread != "" || p[1].Thread != "17.1" {
		t.Fatalf("answered at %q and %q", p[0].Thread, p[1].Thread)
	}
}

func TestSlackInLoose(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.fake.Type("U1", "已接好。", map[string]any{"bot_id": "B1"})
	e.fake.Type("U1", "", map[string]any{"subtype": "message_changed"})
	e.fake.Type("U1", "hello", nil)
	e.hears(t, "U1", "没有送出。请在要回的那条消息下面回复。", 1)
	e.fake.Click("U1", "17.1", "1:0")
	e.hears(t, "U1", "这条已经处理过了", 2)
}

func TestSlackOutRetry(t *testing.T) {
	e := newSlackEnv(t, (*Server).receiveSlack)
	_, zhang := memberUser(t, e.srvEnv, "zhang", "writer")
	e.connect(t)
	e.bind(t, e.key, "U1")
	e.bind(t, zhang, "U2")
	for _, broken := range []string{"U1", "U2"} {
		e.fake.Refuse(broken, "ratelimited")
	}
	e.srv.sendSlack(t.Context())
	e.fake.Refuse("U2", "")
	e.fake.Refuse("U1", "")
	e.srv.sendSlack(t.Context())
	if n := len(e.fake.Posts()); n != 0 {
		t.Fatalf("%d messages within the minute", n)
	}
	e.fake.Refuse("U1", "ratelimited")
	e.later.Add(int64(slackHold))
	e.srv.sendSlack(t.Context())
	if a, b := len(e.said("U1")), len(e.said("U2")); a != 0 || b != 1 {
		t.Fatalf("one refused, the other not: %d and %d messages", a, b)
	}
	e.fake.Refuse("U1", "")
	e.later.Add(int64(slackHold))
	e.srv.sendSlack(t.Context())
	e.srv.sendSlack(t.Context())
	if a, b := len(e.said("U1")), len(e.said("U2")); a != 1 || b != 1 {
		t.Fatalf("a minute later: %d and %d messages, want one each", a, b)
	}
}
