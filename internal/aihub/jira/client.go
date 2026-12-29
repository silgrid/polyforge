// Package jira is AIHub's side of Jira Cloud: the login at Atlassian, the REST calls and the text written there.
package jira

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	AuthURL = "https://auth.atlassian.com"
	APIURL  = "https://api.atlassian.com"
)

// Error is a call Jira refused, in its own words.
type Error struct {
	Status int
	// Code is the login's own name of the refusal, "" from any other call.
	Code  string
	Words string
	// Wait is how long a 429 asks to wait.
	Wait time.Duration
}

func (e *Error) Error() string { return e.Words }

var httpClient = &http.Client{Timeout: 10 * time.Second}

// App is the OAuth app registered at Atlassian.
type App struct {
	AuthURL, APIURL string
	ID, Secret      string
	Callback        string
}

type Token struct {
	Access  string `json:"access_token"`
	Refresh string `json:"refresh_token"`
	Seconds int    `json:"expires_in"`
}

func (a App) AuthorizeURL(state string) string {
	return a.AuthURL + "/authorize?" + url.Values{
		"audience":      {"api.atlassian.com"},
		"client_id":     {a.ID},
		"scope":         {"read:jira-work write:jira-work read:jira-user offline_access"},
		"redirect_uri":  {a.Callback},
		"state":         {state},
		"response_type": {"code"},
		"prompt":        {"consent"},
	}.Encode()
}

func (a App) Exchange(ctx context.Context, code string) (Token, error) {
	return a.token(ctx, map[string]string{"grant_type": "authorization_code", "code": code, "redirect_uri": a.Callback})
}

// Refresh spends the refresh token: the answer carries the next one.
func (a App) Refresh(ctx context.Context, refresh string) (Token, error) {
	return a.token(ctx, map[string]string{"grant_type": "refresh_token", "refresh_token": refresh})
}

func (a App) token(ctx context.Context, body map[string]string) (out Token, err error) {
	body["client_id"], body["client_secret"] = a.ID, a.Secret
	err = call(ctx, http.MethodPost, a.AuthURL+"/oauth/token", "", body, &out)
	return out, err
}

type Site struct {
	ID  string `json:"id"`
	URL string `json:"url"`
}

// Sites is every site the login was granted.
func Sites(ctx context.Context, apiURL, token string) (out []Site, err error) {
	err = call(ctx, http.MethodGet, apiURL+"/oauth/token/accessible-resources", token, nil, &out)
	return out, err
}

func call(ctx context.Context, method, at, token string, body, out any) error {
	var payload io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		payload = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, at, payload)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return refusal(resp)
	}
	if out == nil {
		return nil
	}
	return json.NewDecoder(resp.Body).Decode(out)
}

func refusal(resp *http.Response) error {
	out := &Error{Status: resp.StatusCode}
	var said struct {
		Messages    []string          `json:"errorMessages"`
		Errors      map[string]string `json:"errors"`
		Message     string            `json:"message"`
		Code        string            `json:"error"`
		Description string            `json:"error_description"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&said)
	out.Code = said.Code
	words := said.Messages
	for _, field := range slices.Sorted(maps.Keys(said.Errors)) {
		words = append(words, field+"："+said.Errors[field])
	}
	words = append(words, said.Message, said.Description)
	words = slices.DeleteFunc(words, func(s string) bool { return s == "" })
	if len(words) == 0 {
		words = []string{fmt.Sprintf("HTTP %d", resp.StatusCode)}
	}
	out.Words = strings.TrimRight(strings.Join(words, "；"), ".。 ")
	if resp.StatusCode == http.StatusTooManyRequests {
		seconds, _ := strconv.Atoi(resp.Header.Get("Retry-After"))
		out.Wait = time.Duration(seconds) * time.Second
	}
	return out
}

// LoginExpired is whether err refuses a refresh token for good. Atlassian answers an app's own wrong secret otherwise.
func LoginExpired(err error) bool {
	var refused *Error
	return errors.As(err, &refused) && refused.Status == http.StatusForbidden && refused.Code == "invalid_grant"
}
