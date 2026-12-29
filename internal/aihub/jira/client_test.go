package jira_test

// carries: internal/aihub/jira/*, internal/aihub/jira/jiratest/*

import (
	"context"
	"errors"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/jira"
	"github.com/silgrid/polyforge/internal/aihub/jira/jiratest"
)

func app(f *jiratest.Fake) jira.App {
	return jira.App{AuthURL: f.URL, APIURL: f.URL, ID: jiratest.ClientID, Secret: jiratest.Secret, Callback: "https://hub.example.com/api/v1/jira/callback"}
}

func client(t *testing.T, f *jiratest.Fake) (*jira.Client, jira.Token) {
	t.Helper()
	token, err := app(f).Exchange(context.Background(), f.Person("张三", "c1"))
	if err != nil {
		t.Fatal(err)
	}
	return &jira.Client{APIURL: f.URL, Cloud: "c1", Token: token.Access}, token
}

func TestAuthorizeURL(t *testing.T) {
	got, err := url.Parse(jira.App{AuthURL: jira.AuthURL, ID: "the-id", Secret: "the-secret", Callback: "https://hub.example.com/api/v1/jira/callback"}.AuthorizeURL("a state&"))
	if err != nil {
		t.Fatal(err)
	}
	want := url.Values{
		"audience":      {"api.atlassian.com"},
		"client_id":     {"the-id"},
		"scope":         {"read:jira-work write:jira-work read:jira-user offline_access"},
		"redirect_uri":  {"https://hub.example.com/api/v1/jira/callback"},
		"state":         {"a state&"},
		"response_type": {"code"},
		"prompt":        {"consent"},
	}
	if at := got.Scheme + "://" + got.Host + got.Path; at != "https://auth.atlassian.com/authorize" || got.Query().Encode() != want.Encode() {
		t.Fatalf("%s\nwant %s", got, want.Encode())
	}
}

func TestTooManyRequestsSaysHowLong(t *testing.T) {
	f := jiratest.New(t)
	c, _ := client(t, f)
	f.Fault(func(jiratest.Call) *jiratest.Answer {
		return &jiratest.Answer{Status: 429, RetryAfter: "90", Body: `{"errorMessages":["Rate limit exceeded."]}`}
	})
	_, err := c.Category(context.Background(), "1")
	var refused *jira.Error
	if !errors.As(err, &refused) || refused.Status != 429 || refused.Wait != 90*time.Second {
		t.Fatalf("%#v, want a 429 that waits 90 s", err)
	}
}

func TestRefusalCarriesJirasWordsAndNoSecret(t *testing.T) {
	f := jiratest.New(t)
	c, token := client(t, f)
	ctx := context.Background()
	calls := map[string]func() error{
		"create":  func() error { _, err := c.Create(ctx, jira.Draft{Project: "10000", Type: "3", Title: "t"}); return err },
		"search":  func() error { _, err := c.Mine(ctx, "10000"); return err },
		"refresh": func() error { _, err := app(f).Refresh(ctx, token.Refresh); return err },
		"code":    func() error { _, err := app(f).Exchange(ctx, "a-code"); return err },
	}
	for _, answer := range []struct {
		body, words string
		status      int
	}{
		{`{"errorMessages":["Issue type is not valid."],"errors":{"summary":"Summary is too long.","assignee":"Assignee is required."}}`,
			"Issue type is not valid.；assignee：Assignee is required.；summary：Summary is too long", 400},
		{`{"code":404,"message":"Site not found"}`, "Site not found", 404},
		{`{"error":"invalid_grant","error_description":"Unknown or invalid refresh token."}`, "Unknown or invalid refresh token", 403},
		{`<html>down</html>`, "HTTP 502", 502},
		{"", "", 0},
	} {
		f.Fault(func(jiratest.Call) *jiratest.Answer {
			return &jiratest.Answer{Status: answer.status, Body: answer.body}
		})
		for name, call := range calls {
			err := call()
			var refused *jira.Error
			if err == nil || errors.As(err, &refused) != (answer.status > 0) || answer.words != "" && err.Error() != answer.words {
				t.Errorf("%s: %v, want %q", name, err, answer.words)
			}
			for _, secret := range []string{jiratest.Secret, token.Access, token.Refresh, "a-code"} {
				if err != nil && strings.Contains(err.Error(), secret) {
					t.Errorf("%s quotes a secret: %v", name, err)
				}
			}
		}
	}
}

func TestTextGoesOutAsWritten(t *testing.T) {
	f := jiratest.New(t)
	c, _ := client(t, f)
	ctx := context.Background()
	text := "做什么：把 *这个* 换成 {code}x{code}\n\n[x] <b>为什么</b> & \"因为\"\n# 不是标题"
	made, err := c.Create(ctx, jira.Draft{Project: "10000", Type: "3", Title: "*标题* {code}",
		Body: jira.Body{Text: text, Label: "alpha#8", URL: "https://hub.example.com/t/alpha/8"}})
	if err != nil {
		t.Fatal(err)
	}
	got := f.Issue(made.Key)
	if got.Title != "*标题* {code}" || got.Body != text+"\nalpha#8" || !slices.Equal(got.Links, []string{"https://hub.example.com/t/alpha/8"}) || made.ID != got.ID {
		t.Fatalf("Jira holds %+v", got)
	}
	if err := c.Edit(ctx, made.ID, map[string]any{"description": jira.Body{Label: "alpha#8", URL: "https://hub.example.com/t/alpha/8"}.Doc()}); err != nil {
		t.Fatal(err)
	}
	if got := f.Issue(made.Key); got.Title != "*标题* {code}" || got.Body != "alpha#8" {
		t.Fatalf("after an edit of the body alone Jira holds %+v", got)
	}
	mine, err := c.Mine(ctx, "10000")
	if err != nil || len(mine) != 1 || mine[0].ID != made.ID || !mine[0].LinksTo("https://hub.example.com/t/alpha/8") || mine[0].LinksTo("https://hub.example.com/t/alpha/") {
		t.Fatalf("found %+v %v", mine, err)
	}
}
