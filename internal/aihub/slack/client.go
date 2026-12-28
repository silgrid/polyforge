// Package slack is AIHub's side of Slack: the Web API calls, the Socket Mode connection and the text both ways.
package slack

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"
)

const API = "https://slack.com/api"

type Client struct {
	URL      string
	BotToken string
	AppToken string
}

// Error is a call Slack refused, by its own code.
type Error struct{ Code string }

func (e *Error) Error() string { return e.Code }

var httpClient = &http.Client{Timeout: 10 * time.Second}

// Workspace is where a bot token belongs, and the app's own user there.
type Workspace struct {
	ID   string `json:"team_id"`
	Name string `json:"team"`
	Bot  string `json:"user_id"`
}

func (c *Client) Workspace(ctx context.Context) (w Workspace, err error) {
	err = c.call(ctx, "auth.test", c.BotToken, struct{}{}, &w)
	return w, err
}

// Post is one private message. Text is what a notification shows and, without Blocks, the message itself.
type Post struct {
	Channel string `json:"channel"`
	Thread  string `json:"thread_ts,omitempty"`
	TS      string `json:"ts,omitempty"`
	Text    string `json:"text"`
	Blocks  []any  `json:"blocks,omitempty"`
}

type Posted struct {
	Channel string `json:"channel"`
	TS      string `json:"ts"`
}

// Post sends a message; Channel may be a user id, and the answer names the private chat it went to.
func (c *Client) Post(ctx context.Context, p Post) (out Posted, err error) {
	err = c.call(ctx, "chat.postMessage", c.BotToken, p, &out)
	return out, err
}

// Update rewrites the message p.TS; Channel must be the private chat's id, not the user's.
func (c *Client) Update(ctx context.Context, p Post) error {
	return c.call(ctx, "chat.update", c.BotToken, p, &struct{}{})
}

func (c *Client) socketURL(ctx context.Context) (string, error) {
	var out struct {
		URL string `json:"url"`
	}
	err := c.call(ctx, "apps.connections.open", c.AppToken, struct{}{}, &out)
	return out.URL, err
}

func (c *Client) call(ctx context.Context, method, token string, body, out any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.URL+"/"+method, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	resp, err := httpClient.Do(req)
	if err != nil {
		return withoutURL(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var answer json.RawMessage
	if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
		return err
	}
	var verdict struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(answer, &verdict); err != nil {
		return err
	}
	if !verdict.OK {
		return &Error{Code: verdict.Error}
	}
	return json.Unmarshal(answer, out)
}

// The socket's URL carries a ticket, so no error may quote it.
func withoutURL(err error) error {
	var ue *url.Error
	if errors.As(err, &ue) {
		return ue.Err
	}
	return err
}
