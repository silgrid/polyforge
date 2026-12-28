package slack_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/slack"
	"github.com/silgrid/polyforge/internal/aihub/slack/slacktest"
)

type seen struct {
	mu     sync.Mutex
	order  []string
	online bool
	why    error
	before func()
}

func (s *seen) note(what string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.order = append(s.order, what)
}

func (s *seen) got() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.Join(s.order, " ")
}

func (s *seen) state() (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.online, s.why
}

func (s *seen) Command(user, text string) string {
	s.note("command:" + user + ":" + text)
	return "heard " + text
}
func (s *seen) Message(_ context.Context, m slack.Message) {
	if s.before != nil {
		s.before()
	}
	s.note("message:" + m.Text)
}
func (s *seen) Click(_ context.Context, c slack.Click) {
	s.note("click:" + c.User + ":" + c.TS + ":" + c.Value)
}
func (s *seen) State(online bool, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.online, s.why = online, err
}

func connect(t *testing.T, change func(*slack.Socket, *slacktest.Fake)) (*slacktest.Fake, *seen) {
	t.Helper()
	fake, got := slacktest.New(t), &seen{}
	socket := slack.NewSocket(&slack.Client{URL: fake.URL, AppToken: "xapp-1"}, got)
	socket.Redial = 10 * time.Millisecond
	if change != nil {
		change(socket, fake)
	}
	ctx, stop := context.WithCancel(context.Background())
	var run sync.WaitGroup
	run.Go(func() { socket.Run(ctx) })
	t.Cleanup(func() { stop(); run.Wait() })
	return fake, got
}

func TestSlackSocketAckFirst(t *testing.T) {
	acked := make(chan struct{})
	fake, got := connect(t, func(s *slack.Socket, _ *slacktest.Fake) {
		s.Handler.(*seen).before = func() { <-acked }
	})
	fake.Connected(1)
	// Each returns once acknowledged, while the first is still being handled.
	fake.Type("U1", "hello", nil)
	fake.Click("U1", "17.5", "3:1")
	if said := fake.Command("U1", " 482913"); said != "heard  482913" {
		t.Fatalf("the acknowledgement of a command carries %q", said)
	}
	close(acked)
	fake.Until("both handled in order", func() bool { return got.got() == "command:U1: 482913 message:hello click:U1:17.5:3:1" })
	if online, err := got.state(); !online || err != nil {
		t.Fatalf("state %v %v", online, err)
	}
}

func TestSlackSocketRefresh(t *testing.T) {
	fake, got := connect(t, func(s *slack.Socket, _ *slacktest.Fake) { s.Redial = time.Hour })
	fake.Connected(1)
	fake.Refresh()
	fake.Connected(2)
	fake.Type("U1", "after", nil)
	fake.Until("a message over the new connection", func() bool { return strings.Contains(got.got(), "message:after") })
}

func TestSlackSocketDrop(t *testing.T) {
	fake, got := connect(t, nil)
	fake.Connected(1)
	fake.Drop()
	fake.Connected(2)
	fake.Type("U1", "after", nil)
	fake.Until("a message over the new connection", func() bool { return strings.Contains(got.got(), "message:after") })
}

func TestSlackSocketSilent(t *testing.T) {
	fake, got := connect(t, func(s *slack.Socket, f *slacktest.Fake) {
		s.Ping, s.Pong = 20*time.Millisecond, 50*time.Millisecond
		f.Silence(true)
	})
	fake.Connected(1)
	fake.Silence(false)
	fake.Connected(2)
	fake.Until("the connection that answers stays", func() bool { online, _ := got.state(); return online })
}

func TestSlackSocketRecover(t *testing.T) {
	fake, got := connect(t, func(s *slack.Socket, f *slacktest.Fake) {
		s.Retry = 20 * time.Millisecond
		f.Refuse("apps.connections.open", "invalid_auth")
	})
	fake.Until("the reason", func() bool {
		online, err := got.state()
		var refused *slack.Error
		return !online && errors.As(err, &refused) && refused.Code == "invalid_auth"
	})
	fake.Refuse("apps.connections.open", "")
	fake.Until("back by itself", func() bool { online, err := got.state(); return online && err == nil })
}

func TestSlackSocketUnacknowledged(t *testing.T) {
	fake, got := connect(t, nil)
	for n := range 10 {
		fake.Connected(2*n + 1)
		line := map[string]any{"ts": fmt.Sprintf("17.%d", n)}
		text := fmt.Sprintf("line-%d.", n)
		fake.TypeAndReset("U1", text, line)
		fake.Connected(2*n + 2)
		fake.Type("U1", text, line)
		fake.Until("the line", func() bool { return strings.Contains(got.got(), text) })
		if all := got.got(); strings.Count(all, text) != 1 {
			t.Fatalf("handled %s", all)
		}
		fake.Drop()
	}
}

func TestSlackSocketDuplicate(t *testing.T) {
	fake, got := connect(t, nil)
	fake.Connected(1)
	fake.Type("U1", "once", map[string]any{"ts": "17.1"})
	fake.Type("U1", "once", map[string]any{"ts": "17.1"})
	fake.Drop()
	fake.Connected(2)
	fake.Type("U1", "once", map[string]any{"ts": "17.1", "subtype": "thread_broadcast"})
	fake.Type("U1", "mine", map[string]any{"bot_id": "B1"})
	fake.Type("U1", "", map[string]any{"subtype": "message_changed"})
	fake.Type("U1", "next", nil)
	fake.Until("the next message", func() bool { return strings.Contains(got.got(), "message:next") })
	if all := got.got(); strings.Count(all, "message:") != 2 || strings.Count(all, "message:once") != 1 {
		t.Fatalf("handled %s", all)
	}
}
