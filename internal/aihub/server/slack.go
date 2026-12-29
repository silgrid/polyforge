package server

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io/fs"
	"log"
	"maps"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/slack"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/atomicfile"
)

// SlackFile holds the two tokens in the data directory; no snapshot carries it.
const SlackFile = "slack.json"

const (
	slackEvery   = 3 * time.Second
	slackHold    = time.Minute
	slackCodeTTL = 10 * time.Minute
)

const (
	slackBindFirst = "请先在 Polyforge 的设置里绑定 Slack。"
	slackLoose     = "没有送出。请在要回的那条消息下面回复。"
	slackClickOver = "这条已经处理过了。"
	slackGreeting  = "已接好。队友发来的消息、你的票停下来问你、票做完了，都会发到这里。队友的消息，在那条下面回复就行。"
)

type slackConfig struct {
	BotToken string          `json:"bot_token"`
	AppToken string          `json:"app_token"`
	Team     slack.Workspace `json:"workspace"`
}

// oneTime is whom a code given out stands for, until it runs out.
type oneTime struct {
	user  string
	until time.Time
}

type slackLink struct {
	url     string
	now     func() time.Time
	changed chan struct{}

	mu     sync.Mutex
	online bool
	reason string
	codes  map[string]oneTime
	held   map[string]time.Time
}

func newSlackLink() *slackLink {
	return &slackLink{url: slack.API, now: time.Now, changed: make(chan struct{}, 1), codes: map[string]oneTime{}, held: map[string]time.Time{}}
}

func (s *Server) slackRoutes(m *http.ServeMux) {
	m.HandleFunc("GET /api/v1/slack", s.auth(s.hSlack))
	m.HandleFunc("PUT /api/v1/slack", s.authAdmin(s.hConnectSlack))
	m.HandleFunc("DELETE /api/v1/slack", s.authAdmin(s.hDisconnectSlack))
	m.HandleFunc("POST /api/v1/slack/bind", s.auth(s.hSlackCode))
	m.HandleFunc("DELETE /api/v1/slack/bind", s.auth(s.hUnbindSlack))
}

func (s *Server) hSlack(w http.ResponseWriter, r *http.Request, idn *identity) error {
	cfg, err := s.slackConfig()
	if err != nil {
		return err
	}
	me, err := s.Slack.User(idn.UserID)
	if err != nil {
		return err
	}
	out := api.SlackStatus{Bound: me != nil}
	if cfg != nil {
		out.Connected, out.Workspace = true, cfg.Team.Name
		s.slack.mu.Lock()
		out.Online, out.Reason = s.slack.online, s.slack.reason
		s.slack.mu.Unlock()
	}
	return reply(w, http.StatusOK, out)
}

func (s *Server) hConnectSlack(w http.ResponseWriter, r *http.Request, idn *identity) error {
	var req api.SlackTokens
	if err := decodeBody(r, &req); err != nil {
		return err
	}
	cfg := slackConfig{BotToken: req.BotToken, AppToken: req.AppToken}
	var err error
	if cfg.Team, err = s.slackClient(cfg).Workspace(r.Context()); err != nil {
		return core.Fail(api.ErrCoreBadInput, "SLACK_TOKEN", "%s", slackWhy("Bot Token", err))
	}
	old, err := s.slackConfig()
	if err != nil {
		return err
	}
	// User and chat ids mean nothing in another workspace.
	if old != nil && old.Team.ID != cfg.Team.ID {
		if err := s.Slack.Clear(); err != nil {
			return err
		}
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	if err := atomicfile.Write(filepath.Join(s.DataDir, SlackFile), raw, 0o600); err != nil {
		return err
	}
	if old == nil || old.Team.Bot != cfg.Team.Bot {
		if err := s.Slack.ForgetDMs(); err != nil {
			return err
		}
	}
	s.restartSlack()
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hDisconnectSlack(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := os.Remove(filepath.Join(s.DataDir, SlackFile)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	s.restartSlack()
	if err := s.Slack.Clear(); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) hSlackCode(w http.ResponseWriter, r *http.Request, idn *identity) error {
	return reply(w, http.StatusOK, api.SlackCode{Code: s.slack.newCode(idn.UserID)})
}

func (s *Server) hUnbindSlack(w http.ResponseWriter, r *http.Request, idn *identity) error {
	if err := s.Slack.Unbind(idn.UserID); err != nil {
		return err
	}
	return reply(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) slackConfig() (*slackConfig, error) {
	return readJSON[slackConfig](filepath.Join(s.DataDir, SlackFile))
}

// readJSON is the file at path, nil when there is none.
func readJSON[T any](path string) (*T, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	out := new(T)
	return out, json.Unmarshal(raw, out)
}

func (s *Server) slackClient(cfg slackConfig) *slack.Client {
	return &slack.Client{URL: s.slack.url, BotToken: cfg.BotToken, AppToken: cfg.AppToken}
}

func slackWhy(token string, err error) string {
	var refused *slack.Error
	if !errors.As(err, &refused) {
		return "连不上 Slack：" + err.Error()
	}
	if refused.Code == "missing_scope" {
		return token + " 缺权限（missing_scope）"
	}
	if strings.Contains(refused.Code, "auth") || strings.Contains(refused.Code, "token") {
		return token + " 不对（" + refused.Code + "）"
	}
	return "Slack 不接受（" + refused.Code + "）"
}

func (l *slackLink) newCode(user string) string {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	maps.DeleteFunc(l.codes, func(_ string, c oneTime) bool { return !now.Before(c.until) })
	for {
		n, _ := rand.Int(rand.Reader, big.NewInt(900_000))
		code := strconv.FormatInt(n.Int64()+100_000, 10)
		if _, used := l.codes[code]; !used {
			l.codes[code] = oneTime{user: user, until: now.Add(slackCodeTTL)}
			return code
		}
	}
}

func (l *slackLink) codeOf(code string) (user string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if c := l.codes[code]; l.now().Before(c.until) {
		return c.user
	}
	return ""
}

func (l *slackLink) bound(code, user string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.codes, code)
	delete(l.held, user)
}

func (l *slackLink) state(online bool, reason string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.online, l.reason = online, reason
}

func (s *Server) restartSlack() {
	s.slack.state(false, "")
	select {
	case s.slack.changed <- struct{}{}:
	default:
	}
}

// RunSlack keeps the connection and sends what is due, until ctx ends.
func (s *Server) RunSlack(ctx context.Context) {
	var tasks sync.WaitGroup
	tasks.Go(func() { s.receiveSlack(ctx) })
	tasks.Go(func() { repeat(ctx, slackEvery, s.sendSlack) })
	tasks.Wait()
}

// repeat runs do now and then at every tick, until ctx ends.
func repeat(ctx context.Context, every time.Duration, do func(context.Context)) {
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		do(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Server) receiveSlack(ctx context.Context) {
	for ctx.Err() == nil {
		connected, stop := context.WithCancel(ctx)
		var socket sync.WaitGroup
		if client := s.connectedSlack(); client != nil {
			socket.Go(func() { slack.NewSocket(client, slackEvents{s, client}).Run(connected) })
		}
		select {
		case <-ctx.Done():
		case <-s.slack.changed:
		}
		stop()
		socket.Wait()
	}
}

func (s *Server) connectedSlack() *slack.Client {
	cfg, err := s.slackConfig()
	if err != nil {
		log.Printf("aihub: slack: %v", err)
	}
	if err != nil || cfg == nil {
		return nil
	}
	return s.slackClient(*cfg)
}

// sendSlack is one round over everybody. A person whose messages fail is left alone for a minute; the others are not.
func (s *Server) sendSlack(ctx context.Context) {
	client := s.connectedSlack()
	if client == nil {
		return
	}
	people, err := s.Slack.People()
	if err != nil {
		log.Printf("aihub: slack: %v", err)
	}
	now := s.slack.now()
	for _, who := range people {
		s.slack.mu.Lock()
		held := now.Before(s.slack.held[who.UserID])
		s.slack.mu.Unlock()
		if held {
			continue
		}
		if err := s.tellSlack(ctx, client, who, now); err != nil && ctx.Err() == nil {
			log.Printf("aihub: slack: to %s: %v", who.UserID, err)
			s.slack.mu.Lock()
			s.slack.held[who.UserID] = now.Add(slackHold)
			s.slack.mu.Unlock()
		}
	}
}

func (s *Server) tellSlack(ctx context.Context, client *slack.Client, who core.SlackPerson, now time.Time) error {
	if who.DM == "" {
		sent, err := client.Post(ctx, slack.Post{Channel: who.SlackID, Text: slackGreeting})
		if err != nil {
			return err
		}
		who.DM = sent.Channel
		if err := s.Slack.SetDM(who, who.DM); err != nil {
			return err
		}
	}
	for _, send := range []func(context.Context, *slack.Client, core.SlackPerson, time.Time) error{
		s.sendSlackMessages, s.sendSlackQuestions, s.sendSlackNotices,
	} {
		if err := send(ctx, client, who, now); err != nil {
			return err
		}
	}
	return nil
}

type slackEvents struct {
	s      *Server
	client *slack.Client
}

func (e slackEvents) State(online bool, err error) {
	reason := ""
	if err != nil {
		reason = slackWhy("App Token", err)
	}
	e.s.slack.state(online, reason)
}

func (e slackEvents) Command(slackUser, text string) string {
	code := strings.TrimSpace(text)
	user := e.s.slack.codeOf(code)
	if user == "" {
		return "码不对或过期了，请在设置里重新拿一个。"
	}
	name, err := e.s.Slack.Bind(user, slackUser)
	if errors.Is(err, core.ErrSlackTaken) {
		return "这个 Slack 账号已经绑在别人名下，请先在那个账号里解绑。"
	}
	if err != nil {
		log.Printf("aihub: slack: bind %s: %v", user, err)
		return "没有绑上，请稍后再发一次。"
	}
	e.s.slack.bound(code, user)
	return "已绑定到 " + slack.Escape(name) + "。"
}

func (e slackEvents) Message(ctx context.Context, m slack.Message) {
	e.answer(ctx, m.User, slack.Post{Channel: m.Channel, Thread: m.Thread}, func(who core.SlackPerson) string {
		if known, say := e.s.takeSlackReply(ctx, e.client, who, m); known {
			return say
		}
		if known, say := e.s.takeSlackAnswer(ctx, e.client, who, m); known {
			return say
		}
		return slackLoose
	})
}

func (e slackEvents) Click(ctx context.Context, c slack.Click) {
	e.answer(ctx, c.User, slack.Post{Channel: c.Channel}, func(who core.SlackPerson) string {
		if known, say := e.s.takeSlackClick(ctx, e.client, who, c); known {
			return say
		}
		return slackClickOver
	})
}

// answer finds who slackUser is, lets take act for them alone, and posts what it says, if anything.
func (e slackEvents) answer(ctx context.Context, slackUser string, to slack.Post, take func(core.SlackPerson) string) {
	who, err := e.s.Slack.Person(slackUser)
	if err == nil {
		to.Text = slackBindFirst
		if who != nil {
			to.Text = take(*who)
		}
		if to.Text != "" {
			_, err = e.client.Post(ctx, to)
		}
	}
	if err != nil && ctx.Err() == nil {
		log.Printf("aihub: slack: from %s: %v", slackUser, err)
	}
}
