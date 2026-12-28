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

func (c *Client) GetWorkItem(idOrSlug string) (*api.WorkItem, error) {
	var wi api.WorkItem
	if err := c.Do("GET", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug), nil, &wi); err != nil {
		return nil, err
	}
	return &wi, nil
}

type WorkItemEvent struct {
	ID        int64           `json:"id"`
	CreatedAt string          `json:"created_at"`
	Actor     string          `json:"actor,omitempty"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

func (c *Client) GetWorkItemEvents(idOrSlug string) ([]WorkItemEvent, error) {
	var v struct {
		Attrs struct {
			Events []WorkItemEvent `json:"events"`
		} `json:"attrs"`
	}
	if err := c.Do("GET", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"?include=events", nil, &v); err != nil {
		return nil, err
	}
	return v.Attrs.Events, nil
}

func (c *Client) Queue(project string) ([]api.WorkItem, error) {
	var resp struct {
		Items []api.WorkItem `json:"items"`
	}
	if err := c.Do("GET", "/api/v1/projects/"+url.PathEscape(project)+"/ready-queue", nil, &resp); err != nil {
		return nil, err
	}
	return resp.Items, nil
}

type CreateWorkItemRequest struct {
	Project       string          `json:"project"`
	Goal          string          `json:"goal"`
	Content       *string         `json:"content,omitempty"`
	ParentID      *string         `json:"parent_id,omitempty"`
	Priority      string          `json:"priority,omitempty"`
	Milestone     *string         `json:"milestone,omitempty"`
	Labels        []string        `json:"labels,omitempty"`
	Attrs         map[string]any  `json:"attrs,omitempty"`
	BundleName    *string         `json:"bundle_name,omitempty"`
	RepoInventory json.RawMessage `json:"repo_inventory,omitempty"`
	After         []string        `json:"after,omitempty"`
	Exclusive     bool            `json:"exclusive,omitempty"`
	Status        string          `json:"status,omitempty"`
	Source        string          `json:"source,omitempty"`
	Relations     []Relation      `json:"relations,omitempty"`
}

type Relation struct {
	Kind string `json:"kind"`
	From string `json:"from"`
}

func (c *Client) CreateWorkItem(req CreateWorkItemRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items", req)
}

func (c *Client) GetWorkItemRaw(idOrSlug string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug), nil)
}

func (c *Client) PatchWorkItem(id string, body map[string]any) (json.RawMessage, error) {
	return c.raw("PATCH", "/api/v1/work-items/"+escapeWorkItemRef(id), body)
}

func (c *Client) AddComment(id string, req api.AddCommentRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/comments", req)
}

func (c *Client) CancelWorkItem(id string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/cancel", map[string]any{})
}

func (c *Client) WrapWorkItem(id string, req api.WrapRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/wrap", req)
}

func (c *Client) ListWorkItemsRaw(project, status string, limit int) (json.RawMessage, error) {
	return c.ListWorkItemsFilteredRaw(WorkItemFilter{Project: project, Status: status, Limit: limit})
}

type WorkItemFilter struct {
	Project, Status, Bundle string
	Source                  string
	Parent                  string
	Attrs                   []string
	Limit                   int
	After                   string
}

func (f WorkItemFilter) path() string {
	return f.pathAt("/api/v1/work-items")
}

func (f WorkItemFilter) pathAt(base string) string {
	q := url.Values{}
	for k, v := range map[string]string{"project": f.Project, "status": f.Status, "source": f.Source, "bundle": f.Bundle, "parent": f.Parent, "after": f.After} {
		if v != "" {
			q.Set(k, v)
		}
	}
	for _, a := range f.Attrs {
		q.Add("attr", a)
	}
	if f.Limit > 0 {
		q.Set("limit", strconv.Itoa(f.Limit))
	}
	return base + "?" + q.Encode()
}

const listChildrenLimit = 1000

func (c *Client) ListChildren(parentID string) ([]api.WorkItem, error) {
	items, err := c.ListWorkItems(WorkItemFilter{Parent: parentID, Limit: listChildrenLimit})
	if err != nil {
		return nil, err
	}
	out := items[:0]
	for _, wi := range items {
		if wi.ParentID != nil && *wi.ParentID == parentID {
			out = append(out, wi)
		}
	}
	return out, nil
}

func (c *Client) ListWorkItems(f WorkItemFilter) ([]api.WorkItem, error) {
	var out struct {
		Items []api.WorkItem `json:"items"`
	}
	if err := c.Do("GET", f.path(), nil, &out); err != nil {
		return nil, err
	}
	return out.Items, nil
}

func (c *Client) ListWorkItemsFilteredRaw(f WorkItemFilter) (json.RawMessage, error) {
	return c.raw("GET", f.path(), nil)
}

func (c *Client) ListWorkItemSummariesRaw(f WorkItemFilter) (json.RawMessage, error) {
	return c.raw("GET", f.pathAt("/api/v1/work-items/summary"), nil)
}

func (c *Client) WriteAttrs(id string, req api.AttrsWriteRequest) (*api.WorkItem, error) {
	var out api.WorkItem
	if err := c.SignedDo("PATCH", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/attrs", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) ReadyQueueRaw(project string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/projects/"+url.PathEscape(project)+"/ready-queue", nil)
}

func (c *Client) AddDependency(blocking, blocked, kind string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(blocked)+"/dependencies",
		map[string]string{"blocking_wi_id": blocking, "kind": kind})
}

func (c *Client) RemoveDependency(blocking, blocked, kind string) (json.RawMessage, error) {
	return c.raw("DELETE", "/api/v1/work-items/"+escapeWorkItemRef(blocked)+"/dependencies/"+
		escapeWorkItemRef(blocking)+"/"+url.PathEscape(kind), nil)
}

func (c *Client) DependenciesRaw(idOrSlug string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"/dependencies", nil)
}

const SearchExcerptRunes = 120

func (c *Client) SearchMemories(project, q, memType string, tags []string, limit int, match, sort, after, writerKind string) (json.RawMessage, error) {
	v := url.Values{}
	v.Set("project", project)
	if q != "" {
		v.Set("q", q)
	}
	if match != "" {
		v.Set("match", match)
	}
	if sort != "" {
		v.Set("sort", sort)
	}
	if after != "" {
		v.Set("after", after)
	}
	v.Set("excerpt", strconv.Itoa(SearchExcerptRunes))
	if memType != "" {
		v.Set("type", memType)
	}
	if len(tags) > 0 {
		v.Set("tags", strings.Join(tags, ","))
	}
	if limit > 0 {
		v.Set("limit", strconv.Itoa(limit))
	}
	if writerKind != "" {
		v.Set("writer_kind", writerKind)
	}
	return c.raw("GET", "/api/v1/memories/search?"+v.Encode(), nil)
}

func (c *Client) GetMemory(id string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/memories/"+url.PathEscape(id), nil)
}

func (c *Client) GetMemoryContent(id string) ([]byte, error) {
	return c.send(context.Background(), "GET", "/api/v1/memories/"+url.PathEscape(id)+"?format=content", nil)
}

type (
	UserCreateRequest    = api.UserCreateRequest
	UserPatchRequest     = api.UserPatchRequest
	ApiKeyCreateRequest  = api.APIKeyCreateRequest
	ProjectCreateRequest = api.ProjectCreateRequest
	ProjectMember        = api.ProjectMember
	ProjectPatchRequest  = api.ProjectPatchRequest
	RepoRef              = api.ProjectRepo
)

func (c *Client) CreateUser(req UserCreateRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/users", req)
}

func (c *Client) ListUsers() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/users", nil)
}

func (c *Client) GetUser(id string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/users/"+url.PathEscape(id), nil)
}

func (c *Client) PatchUser(id string, req UserPatchRequest) (json.RawMessage, error) {
	return c.raw("PATCH", "/api/v1/users/"+url.PathEscape(id), req)
}

func (c *Client) SearchUsers(q string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/users/search?"+url.Values{"q": {q}}.Encode(), nil)
}

func (c *Client) Me() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/me", nil)
}

func (c *Client) CreateApiKey(req ApiKeyCreateRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/api-keys", req)
}

func (c *Client) ListApiKeys() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/api-keys", nil)
}

func (c *Client) RevokeApiKey(id string) (json.RawMessage, error) {
	return c.raw("DELETE", "/api/v1/api-keys/"+url.PathEscape(id), nil)
}

func (c *Client) CreateProject(req ProjectCreateRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/projects", req)
}

func (c *Client) ListProjects(includeDeactivated bool) (json.RawMessage, error) {
	path := "/api/v1/projects"
	if includeDeactivated {
		path += "?include_deactivated=1"
	}
	return c.raw("GET", path, nil)
}

func (c *Client) GetProject(idOrName string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/projects/"+url.PathEscape(idOrName), nil)
}

func (c *Client) PatchProject(idOrName string, req ProjectPatchRequest) (json.RawMessage, error) {
	return c.raw("PATCH", "/api/v1/projects/"+url.PathEscape(idOrName), req)
}

func (c *Client) DeleteProject(idOrName string, dryRun bool) (json.RawMessage, error) {
	path := "/api/v1/projects/" + url.PathEscape(idOrName)
	if dryRun {
		path += "?dry_run=1"
	}
	return c.raw("DELETE", path, nil)
}

func (c *Client) DeactivateProject(idOrName string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/projects/"+url.PathEscape(idOrName)+"/deactivate", nil)
}

func (c *Client) RestoreProject(idOrName string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/projects/"+url.PathEscape(idOrName)+"/restore", nil)
}

func (c *Client) Backup() (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/admin/backup", map[string]any{})
}

type (
	MachineHeartbeat       = api.MachineHeartbeat
	MachineHeartbeatResult = api.MachineHeartbeatResult
	MachineStatus          = api.MachineStatus
	MachinesList           = api.MachinesList
)

func (c *Client) Heartbeat(req MachineHeartbeat) (*MachineHeartbeatResult, error) {
	var out MachineHeartbeatResult
	if err := c.SignedDo("POST", "/api/v1/machines/heartbeat", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) ListMachinesRaw() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/machines", nil)
}

func (c *Client) SessionClaim(req api.SessionClaimRequest) (*api.SessionClaimResponse, error) {
	var out api.SessionClaimResponse
	if err := c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(req.WorkItemID)+"/claim", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) SessionAttach(wi string, req api.SessionAttachRequest) (*api.SessionClaimResponse, error) {
	var out api.SessionClaimResponse
	if err := c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/session-attach", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) ForceEndSession(wi, reason string) error {
	return c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/force-end-session",
		api.ForceEndSessionRequest{Reason: reason}, nil)
}

func (c *Client) SessionVerify(wi, sessionID string) (*api.SessionVerifyResponse, error) {
	var out api.SessionVerifyResponse
	req := api.SessionVerifyRequest{SessionID: sessionID}
	if err := c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/session-verify", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) SessionEnd(wi string, req api.SessionEndRequest) error {
	return c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/session-end", req, nil)
}

func (c *Client) ResumeParkedWorkItem(idOrSlug string, req api.ResumeParkedRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"/resume-parked", req)
}

func (c *Client) TransitionWorkItem(idOrSlug string, req api.TransitionRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"/transition", req)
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

func (c *Client) Inbox(faces string, wait time.Duration) (*api.MachineInbox, error) {
	path := "/api/v1/machines/inbox?faces=" + url.QueryEscape(faces)
	if wait > 0 {
		path += "&wait=" + wait.String()
	}
	var out api.MachineInbox
	if err := c.SignedDo("GET", path, nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) AnswerQuery(qid string, body api.QueryAnswerBody) error {
	return c.SignedDo("POST", "/api/v1/queries/"+url.PathEscape(qid)+"/answer", body, nil)
}

func (c *Client) ProgressQuery(wi, artifactPath string) (*api.QueryAnswerBody, error) {
	path := "/api/v1/work-items/" + escapeWorkItemRef(wi)
	if artifactPath != "" {
		path += "/artifact-query"
	} else {
		path += "/progress-query"
	}
	var out api.QueryAnswerBody
	if err := c.SignedDo("POST", path, api.ProgressQuery{WorkItem: wi, ArtifactPath: artifactPath}, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) RekeyMachine(machineID, publicKey string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/machines/"+url.PathEscape(machineID)+"/rekey", api.RekeyRequest{PublicKey: publicKey})
}

func (c *Client) SendMessage(req api.SendMessage) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/messages", req)
}

func (c *Client) ListConversations() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/conversations", nil)
}

func (c *Client) GetConversation(convID string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/conversations/"+url.PathEscape(convID), nil)
}

func (c *Client) CreateGroup(req api.CreateGroup) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/conversations", req)
}

func (c *Client) AddGroupMembers(convID string, members []string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/conversations/"+url.PathEscape(convID)+"/members", api.AddMembers{Members: members})
}

func (c *Client) LeaveGroup(convID string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/conversations/"+url.PathEscape(convID)+"/leave", nil)
}

func (c *Client) DeleteGroup(convID string) (json.RawMessage, error) {
	return c.raw("DELETE", "/api/v1/conversations/"+url.PathEscape(convID), nil)
}

func (c *Client) ProjectContacts(project string) ([]api.ProjectMemberContact, error) {
	return c.projectContacts(context.Background(), project, "")
}

func (c *Client) ProjectContactsWithCaller(ctx context.Context, project string) ([]api.ProjectMemberContact, error) {
	return c.projectContacts(ctx, project, "?include_caller=true")
}

func (c *Client) projectContacts(ctx context.Context, project, query string) ([]api.ProjectMemberContact, error) {
	var answer api.ProjectMemberContacts
	if err := c.DoContext(ctx, "GET", "/api/v1/projects/"+url.PathEscape(project)+"/members"+query, nil, &answer); err != nil {
		return nil, err
	}
	return answer.Contacts, nil
}

func (c *Client) ListMessages(convID string, after, before int64, limit int) (json.RawMessage, error) {
	v := url.Values{}
	if after > 0 {
		v.Set("after", strconv.FormatInt(after, 10))
	}
	if before > 0 {
		v.Set("before", strconv.FormatInt(before, 10))
	}
	if limit > 0 {
		v.Set("limit", strconv.Itoa(limit))
	}
	path := "/api/v1/conversations/" + url.PathEscape(convID) + "/messages"
	if enc := v.Encode(); enc != "" {
		path += "?" + enc
	}
	return c.raw("GET", path, nil)
}

func (c *Client) GetMessage(id string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/messages/"+url.PathEscape(id), nil)
}

func (c *Client) Acknowledge(convID string, seq int64) (json.RawMessage, error) {
	return c.send(context.Background(), "POST", "/api/v1/messages/ack", api.AckMessage{ConversationID: convID, Seq: seq})
}

func (c *Client) SetAPIKey(key string) {
	c.keyMu.Lock()
	c.APIKey = key
	c.keyMu.Unlock()
}
