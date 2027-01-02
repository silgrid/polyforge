package aihubclient

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

type Client struct {
	BaseURL    string
	APIKey     string
	keyMu      sync.RWMutex
	HTTP       *http.Client
	MachineID  string
	MachineKey ed25519.PrivateKey
	Header     http.Header
}

func New(baseURL, apiKey string) *Client {
	return &Client{
		BaseURL: baseURL,
		APIKey:  apiKey,
		HTTP:    &http.Client{Timeout: 60 * time.Second},
	}
}

func (c *Client) Do(method, path string, body, out any) error {
	return c.DoContext(context.Background(), method, path, body, out)
}

func (c *Client) DoContext(ctx context.Context, method, path string, body, out any) error {
	data, err := c.send(ctx, method, path, body)
	if err != nil || out == nil || len(data) == 0 {
		return err
	}
	return json.Unmarshal(data, out)
}

func (c *Client) send(ctx context.Context, method, path string, body any) ([]byte, error) {
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+path, rdr)
	if err != nil {
		return nil, err
	}
	c.stamp(req)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, typedError(resp.StatusCode, data)
	}
	return data, nil
}

func (c *Client) stamp(req *http.Request) {
	c.keyMu.RLock()
	key := c.APIKey
	c.keyMu.RUnlock()
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	for k, vs := range c.Header {
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
}

func (c *Client) Forward(ctx context.Context, method, pathQuery string, body []byte, contentType string) (int, string, []byte, error) {
	var rdr io.Reader
	if len(body) > 0 {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.BaseURL+pathQuery, rdr)
	if err != nil {
		return 0, "", nil, err
	}
	c.stamp(req)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return 0, "", nil, err
	}
	return resp.StatusCode, resp.Header.Get("Content-Type"), data, nil
}

func (c *Client) raw(method, path string, body any) (json.RawMessage, error) {
	var raw json.RawMessage
	if err := c.Do(method, path, body, &raw); err != nil {
		return nil, err
	}
	return raw, nil
}

func typedError(status int, data []byte) error {
	var ae api.Error
	if json.Unmarshal(data, &ae) == nil && ae.Code != "" {
		return &ae
	}
	return &api.Error{
		Code:   fmt.Sprintf("HTTP-%d", status),
		Detail: fmt.Sprintf("HTTP %d: %.200s", status, data),
	}
}

func escapeWorkItemRef(ref string) string {
	if decoded, err := url.PathUnescape(ref); err == nil {
		ref = decoded
	}
	return url.PathEscape(ref)
}

func (c *Client) SetMachineIdentity(machineID string, key ed25519.PrivateKey) {
	c.MachineID = machineID
	c.MachineKey = key
}

func (c *Client) SignedDo(method, path string, body, out any) error {
	data, err := c.signedSend(method, path, body)
	if err != nil || out == nil || len(data) == 0 {
		return err
	}
	return json.Unmarshal(data, out)
}

func (c *Client) signedSend(method, path string, body any) ([]byte, error) {
	if c.MachineKey == nil || c.MachineID == "" {
		return nil, &api.Error{Code: api.ErrAuthUnauthorized, Detail: "machine identity is not loaded"}
	}
	var raw []byte
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		raw = b
	}
	ts := time.Now().Unix()
	req, err := http.NewRequest(method, c.BaseURL+path, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	c.stamp(req)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set(machinesign.HeaderMachineID, c.MachineID)
	req.Header.Set(machinesign.HeaderTimestamp, strconv.FormatInt(ts, 10))
	nonce := machinesign.NewNonce()
	req.Header.Set(machinesign.HeaderNonce, nonce)
	// The server verifies the decoded path, so the signature covers the unescaped one.
	signPath := path
	if i := strings.IndexByte(signPath, '?'); i >= 0 {
		signPath = signPath[:i]
	}
	if p, err := url.PathUnescape(signPath); err == nil {
		signPath = p
	}
	req.Header.Set(machinesign.HeaderSignature, machinesign.Sign(c.MachineKey, method, signPath, raw, ts, c.MachineID, nonce))
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, typedError(resp.StatusCode, data)
	}
	return data, nil
}

func (c *Client) SetAPIKey(key string) {
	c.keyMu.Lock()
	c.APIKey = key
	c.keyMu.Unlock()
}
