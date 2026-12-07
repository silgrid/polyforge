// Package aihubclient is the shared HTTP client for the aihub server, used
// by runtime (session claim/attach/force-end/end), observe (read-through)
// and the CLI verbs. Wire types come from internal/common/api; error
// decoding maps the typed errStatus envelope back into *api.Error.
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

// Client talks to one aihub server.
type Client struct {
	BaseURL string
	// APIKey is the credential at construction; SetAPIKey swaps it under
	// keyMu (a same-identity key rotation of a running Cell).
	APIKey string
	keyMu  sync.RWMutex
	HTTP   *http.Client
	// MachineID/MachineKey are the daemon's cross-machine identity; nil key
	// = SignedDo refuses (no machine face).
	MachineID  string
	MachineKey ed25519.PrivateKey
	// Header carries extra request headers stamped on every call (the CLI's
	// daemon-mediated client routes with X-PF-Profile).
	Header http.Header
}

func New(baseURL, apiKey string) *Client {
	return &Client{
		BaseURL: baseURL,
		APIKey:  apiKey,
		HTTP:    &http.Client{Timeout: 60 * time.Second},
	}
}

// Do performs a typed request. body may be nil. out receives the decoded
// JSON response when non-nil. Non-2xx answers decode as *api.Error.
func (c *Client) Do(method, path string, body, out any) error {
	return c.DoContext(context.Background(), method, path, body, out)
}

// DoContext is Do bounded by ctx: a caller that must not wait the
// client's full timeout gives the request its own deadline.
func (c *Client) DoContext(ctx context.Context, method, path string, body, out any) error {
	data, err := c.send(ctx, method, path, body)
	if err != nil || out == nil || len(data) == 0 {
		return err
	}
	return json.Unmarshal(data, out)
}

// send performs one authenticated request and returns the response body
// (bounded to 32 MiB); a non-2xx answer is the typed error.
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

// stamp sets the credential (when the client holds one) and the extra
// headers on one request.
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

// Forward relays one raw request (method, path with query, body, content
// type) to aihub with this client's credential and answers the response
// status, content type and body unchanged (bounded to 32 MiB). It is the
// daemon's data-plane proxy primitive (daemon/proxy.go): a transport
// failure is the error, every HTTP answer — 4xx/5xx included — is a result.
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

// raw performs one CLI-facing passthrough call: out is the undecoded
// response body so --json mode hands the server payload through verbatim.
func (c *Client) raw(method, path string, body any) (json.RawMessage, error) {
	var raw json.RawMessage
	if err := c.Do(method, path, body, &raw); err != nil {
		return nil, err
	}
	return raw, nil
}

// typedError maps a non-2xx response body back into *api.Error: the
// typed envelope when one is present, a status-synthesized code
// otherwise (a proxy's HTML 502/504 page, a bare 404).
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

// escapeWorkItemRef escapes one work-item reference (an id or a
// "<project>#<seq>" slug) into a single URL path segment. A pre-encoded
// spelling is decoded once first: the data-plane proxy forwards the escaped
// path byte for byte, so the CLI's own escaping is the only
// encoding on the wire and "workbench%231" must resolve to the same item as
// "task#1" instead of reaching the Hub double-escaped. A malformed
// escape stays literal and is escaped normally.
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

// WorkItemEvent is one entry of a work item's aihub event history
// (the `?include=events` read of the work item's route: the events ride
// the answer's attrs, presentation-only, never persisted there).
type WorkItemEvent struct {
	ID        int64           `json:"id"`
	CreatedAt string          `json:"created_at"`
	Actor     string          `json:"actor,omitempty"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

// GetWorkItemEvents answers the work item's event history (the one
// durable record of whether a ticket has run before: a session
// lifecycle event or a resume marks release progress, polyforge#47
// AC6).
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

// Queue returns the ready queue's executable items for autonomous
// claiming (the daemon auto-pull).
func (c *Client) Queue(project string) ([]api.WorkItem, error) {
	var resp struct {
		Items []api.WorkItem `json:"items"`
	}
	if err := c.Do("GET", "/api/v1/projects/"+url.PathEscape(project)+"/ready-queue", nil, &resp); err != nil {
		return nil, err
	}
	return resp.Items, nil
}

// ---------------------------------------------------------------------------
// CLI-facing endpoints.
//
// These return the RAW response body (json.RawMessage) so the CLI's
// --json mode can pass the server payload through verbatim; the human
// renderers decode their own view structs from the same bytes. Endpoint
// surface is the v0 openapi face minus the deleted SYNC-*/revision-chain
// rows (git IS the revision chain in v1).
//
// Only additive methods live here: no existing signature above changes.
// ---------------------------------------------------------------------------

// CreateWorkItemRequest is the work-item create body.
type CreateWorkItemRequest struct {
	Project    string         `json:"project"`
	Goal       string         `json:"goal"`
	Content    *string        `json:"content,omitempty"`
	ParentID   *string        `json:"parent_id,omitempty"`
	Priority   string         `json:"priority,omitempty"`
	Milestone  *string        `json:"milestone,omitempty"`
	Labels     []string       `json:"labels,omitempty"`
	Attrs      map[string]any `json:"attrs,omitempty"`
	BundleName *string        `json:"bundle_name,omitempty"`
	// RepoInventory is passed through to aihub as given (reference.md §2.1:
	// [{name}] of project repos), so aihub refuses what it does not accept
	// (url, subdir, any other key) instead of the CLI dropping it.
	RepoInventory json.RawMessage `json:"repo_inventory,omitempty"`
	// After lists the work items (id or slug) this one runs after: aihub
	// writes one `blocks` edge per entry inside the create transaction,
	// or refuses the whole create (polyforge#161).
	After []string `json:"after,omitempty"`
	// Exclusive (needs BundleName) asks aihub to refuse the create CORE-409
	// OPEN_ON_BUNDLE while another work item of the project on the same
	// bundle is unfinished (a lane's `exclusive: true`).
	Exclusive bool `json:"exclusive,omitempty"`
	// Status is the status filed: "" (draft) or ready, which aihub takes
	// only from a schedule's create.
	Status string `json:"status,omitempty"`
	// Source is the station's stamp (human, ai, schedule:<name>); aihub
	// reads it only off a create the station's machine key signed.
	Source string `json:"source,omitempty"`
	// Relations are the create-time edges {kind, from}: the new work item
	// is the second side (`dep add from new --kind kind`).
	Relations []Relation `json:"relations,omitempty"`
}

// Relation is one create-time edge.
type Relation struct {
	Kind string `json:"kind"`
	From string `json:"from"`
}

// CreateWorkItem creates a work item and returns the raw detail record.
func (c *Client) CreateWorkItem(req CreateWorkItemRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items", req)
}

// GetWorkItemRaw reads the detail record undecoded (--json passthrough).
func (c *Client) GetWorkItemRaw(idOrSlug string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug), nil)
}

// PatchWorkItem updates the PATCHable field set. body must contain only
// keys from aihub's whitelist {goal, content, labels, priority,
// milestone, waiting_on, clean_pause, bundle_name} — any other key
// (attrs included) answers CORE-400 IMMUTABLE server-side.
func (c *Client) PatchWorkItem(id string, body map[string]any) (json.RawMessage, error) {
	return c.raw("PATCH", "/api/v1/work-items/"+escapeWorkItemRef(id), body)
}

// AddComment appends one comment to a work item. There is
// no edit and no delete: the only write is this append.
func (c *Client) AddComment(id string, req api.AddCommentRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/comments", req)
}

// CancelWorkItem terminates a queued/paused/blocked WI (no active
// generation).
func (c *Client) CancelWorkItem(id string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/cancel", map[string]any{})
}

// WrapWorkItem is the hub's terminal verdict on a work item with no
// bundle (queued/paused/blocked -> wrapped, or failed with req.Fail).
func (c *Client) WrapWorkItem(id string, req api.WrapRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/wrap", req)
}

// ListWorkItemsRaw lists work items undecoded (0 limit = the server
// default cap).
func (c *Client) ListWorkItemsRaw(project, status string, limit int) (json.RawMessage, error) {
	return c.ListWorkItemsFilteredRaw(WorkItemFilter{Project: project, Status: status, Limit: limit})
}

// WorkItemFilter is a list query beyond project and status. Attrs are
// aihub's attrs filters, each `<path>:<value>` (the attr at the dot path
// is that string; GET /work-items?attr=…, repeatable).
type WorkItemFilter struct {
	Project, Status, Bundle string
	// Source narrows to human, ai, schedule or schedule:<name>.
	Source string
	// Parent narrows the page to one parent's children ("" = any;
	// polyforge#117: the epic lane's daemon lists an epic's children).
	Parent string
	Attrs  []string
	Limit  int
	// After is a previous page's next_cursor: the page continues strictly
	// after it ("" = the first page; polyforge#286).
	After string
}

// path is the list request a filter selects (empty fields are left off;
// Attrs keep their order).
func (f WorkItemFilter) path() string {
	return f.pathAt("/api/v1/work-items")
}

// pathAt is the filter's query on the list route base.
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

// listChildrenLimit caps the children page the request names: the server
// clamps to its own maximum, and an epic's children live far below it.
const listChildrenLimit = 1000

// ListChildren lists the work items whose parent is parentID, newest
// first (the epic lane's daemon reads an epic's children through it,
// polyforge#117). The answer is validated at the boundary the response
// crosses: a work item whose parent_id is not parentID never enters an
// epic's snapshot or its running re-check, whatever the server paged —
// a server that ignores the parent parameter answers the whole
// project's page, and the filter keeps the answer the epic's own.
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

// ListWorkItems lists the work items a filter selects, newest first.
func (c *Client) ListWorkItems(f WorkItemFilter) ([]api.WorkItem, error) {
	var out struct {
		Items []api.WorkItem `json:"items"`
	}
	if err := c.Do("GET", f.path(), nil, &out); err != nil {
		return nil, err
	}
	return out.Items, nil
}

// ListWorkItemsFilteredRaw is ListWorkItems undecoded (the raw server
// body).
func (c *Client) ListWorkItemsFilteredRaw(f WorkItemFilter) (json.RawMessage, error) {
	return c.raw("GET", f.path(), nil)
}

// ListWorkItemSummariesRaw is the summary list a filter selects, undecoded
// (GET /api/v1/work-items/summary, polyforge#286): the rows
// ListWorkItemsFilteredRaw answers cut to api.WorkItemSummary. An AIHub
// that predates the route reads "summary" as a work-item reference and
// answers CORE-404 — that answer is the caller's, never a fall back to the
// full list.
func (c *Client) ListWorkItemSummariesRaw(f WorkItemFilter) (json.RawMessage, error) {
	return c.raw("GET", f.pathAt("/api/v1/work-items/summary"), nil)
}

// WriteAttrs writes one top-level attrs key of a work item (PATCH
// /work-items/{id}/attrs, workflow contract 1): a signed machine request,
// fenced by req.If (CORE-409 ATTRS_IF_MISMATCH when a condition does not
// hold). The daemon's pending-writes sink is its only caller; a step
// reaches it only through that sink.
func (c *Client) WriteAttrs(id string, req api.AttrsWriteRequest) (*api.WorkItem, error) {
	var out api.WorkItem
	if err := c.SignedDo("PATCH", "/api/v1/work-items/"+escapeWorkItemRef(id)+"/attrs", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ReadyQueueRaw is the raw-body variant of Queue (same endpoint).
func (c *Client) ReadyQueueRaw(project string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/projects/"+url.PathEscape(project)+"/ready-queue", nil)
}

// AddDependency creates the edge (blocking, blocked, kind) — "blocking
// blocks blocked" for blocks, "blocked fixes blocking" for fixes,
// "blocked follows up blocking" for follows_up (POST
// /work-items/{blocked}/dependencies; both sides accept an id or a
// slug). Answers the raw two-sided dependency view of blocked.
func (c *Client) AddDependency(blocking, blocked, kind string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(blocked)+"/dependencies",
		map[string]string{"blocking_wi_id": blocking, "kind": kind})
}

// RemoveDependency deletes the edge (blocking, blocked, kind). Answers
// the raw dependency view of blocked.
func (c *Client) RemoveDependency(blocking, blocked, kind string) (json.RawMessage, error) {
	return c.raw("DELETE", "/api/v1/work-items/"+escapeWorkItemRef(blocked)+"/dependencies/"+
		escapeWorkItemRef(blocking)+"/"+url.PathEscape(kind), nil)
}

// DependenciesRaw reads a work item's two-sided dependency view.
func (c *Client) DependenciesRaw(idOrSlug string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"/dependencies", nil)
}

// SearchExcerptRunes is the content excerpt length SearchMemories asks
// for: the search answer is memory.Entry rows (no body), and the server
// only attaches content_excerpt when the caller names a length (without
// it the recall table has no text).
const SearchExcerptRunes = 120

// SearchMemories runs the memory retrieval (06 §5.1). A non-empty q is
// the keyword search; an empty q is browse mode (the
// human direct-aihub path only): the readable active memories as a
// page, answered as {items, total, next_cursor?}. memType, tags and
// limit are optional filters; match is the keyword search mode ("" —
// the server default, every token must match — or "any", the ranked
// any-term mode). sort ("updated"/"created") and after (a previous
// browse page's next_cursor) are the browse paging parameters, sent
// only when non-empty: aihub answers MEM-400 when they ride a keyword
// search, so the mixed shape is refused there, never paraphrased here.
// writerKind ("session"/"step", polyforge#107's writer filter) is sent
// only when non-empty, in both modes — the caller validates it.
// Each keyword hit carries a SearchExcerptRunes content_excerpt.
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

// GetMemory reads one memory's metadata (GET /api/v1/memories/{id}, the
// v1 per-id memory face): the default JSON response is the memory.Entry
// metadata and carries NO content — the body only comes back from
// GetMemoryContent (?format=content). Raw so the CLI's --json mode can
// hand the server metadata through verbatim.
func (c *Client) GetMemory(id string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/memories/"+url.PathEscape(id), nil)
}

// GetMemoryContent reads one memory's body (GET
// /api/v1/memories/{id}?format=content): the server answers the bare
// body (no front-matter) as text/markdown, NOT JSON, so the body bytes
// are returned undecoded — a JSON decode would refuse plain markdown.
func (c *Client) GetMemoryContent(id string) ([]byte, error) {
	return c.send(context.Background(), "GET", "/api/v1/memories/"+url.PathEscape(id)+"?format=content", nil)
}

// The admin request bodies are the shared common/api wire types.
type (
	UserCreateRequest    = api.UserCreateRequest
	UserPatchRequest     = api.UserPatchRequest
	ApiKeyCreateRequest  = api.APIKeyCreateRequest
	ProjectCreateRequest = api.ProjectCreateRequest
	ProjectMember        = api.ProjectMember
	ProjectPatchRequest  = api.ProjectPatchRequest
	RepoRef              = api.ProjectRepo
)

// CreateUser issues a user (M1).
func (c *Client) CreateUser(req UserCreateRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/users", req)
}

// ListUsers lists users (M1).
func (c *Client) ListUsers() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/users", nil)
}

// GetUser reads one user (M1).
func (c *Client) GetUser(id string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/users/"+url.PathEscape(id), nil)
}

// PatchUser updates display_name and/or role (M1).
func (c *Client) PatchUser(id string, req UserPatchRequest) (json.RawMessage, error) {
	return c.raw("PATCH", "/api/v1/users/"+url.PathEscape(id), req)
}

// SearchUsers is the member picker's search (GET /api/v1/users/search,
// polyforge#286; an admin or a project maintainer): human users whose
// display name contains q, as id + display name + type.
func (c *Client) SearchUsers(q string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/users/search?"+url.Values{"q": {q}}.Encode(), nil)
}

// Me reads the calling key's own identity (GET /api/v1/me,
// polyforge#286; any key): id, display name, user type, global role and
// the key's project scope.
func (c *Client) Me() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/me", nil)
}

// CreateApiKey mints a key (M2).
func (c *Client) CreateApiKey(req ApiKeyCreateRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/api-keys", req)
}

// ListApiKeys lists key metadata, never material (M2).
func (c *Client) ListApiKeys() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/api-keys", nil)
}

// RevokeApiKey sets revoked_at (M2).
func (c *Client) RevokeApiKey(id string) (json.RawMessage, error) {
	return c.raw("DELETE", "/api/v1/api-keys/"+url.PathEscape(id), nil)
}

// CreateProject creates a project (M3).
func (c *Client) CreateProject(req ProjectCreateRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/projects", req)
}

// ListProjects lists the caller's readable projects (M3; polyforge#290:
// every project for an unscoped admin key, the key user's member projects
// otherwise). The default view carries the active line only;
// includeDeactivated adds the deactivated projects (polyforge#30's
// lists-hide rule; a caller probing reachability passes false and reads
// only whether the server answered).
func (c *Client) ListProjects(includeDeactivated bool) (json.RawMessage, error) {
	path := "/api/v1/projects"
	if includeDeactivated {
		path += "?include_deactivated=1"
	}
	return c.raw("GET", path, nil)
}

// GetProject reads one project by id or name (M3).
func (c *Client) GetProject(idOrName string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/projects/"+url.PathEscape(idOrName), nil)
}

// PatchProject updates a project and/or its membership rows (M3).
func (c *Client) PatchProject(idOrName string, req ProjectPatchRequest) (json.RawMessage, error) {
	return c.raw("PATCH", "/api/v1/projects/"+url.PathEscape(idOrName), req)
}

// DeleteProject hard-deletes a project (DELETE /api/v1/projects/{id};
// admin only). dryRun runs the same checks and answers the same body
// with nothing written (?dry_run=1 — the CLI's confirmation preflight).
func (c *Client) DeleteProject(idOrName string, dryRun bool) (json.RawMessage, error) {
	path := "/api/v1/projects/" + url.PathEscape(idOrName)
	if dryRun {
		path += "?dry_run=1"
	}
	return c.raw("DELETE", path, nil)
}

// DeactivateProject moves a project to the deactivated state
// (polyforge#30, POST /api/v1/projects/{id}/deactivate): from then on
// the server refuses every write that does work on the project while
// its reads keep answering; nothing is deleted. The answer is the
// whole project (status deactivated).
func (c *Client) DeactivateProject(idOrName string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/projects/"+url.PathEscape(idOrName)+"/deactivate", nil)
}

// RestoreProject moves a deactivated project back to active
// (POST /api/v1/projects/{id}/restore): every refused write is accepted
// again immediately.
func (c *Client) RestoreProject(idOrName string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/projects/"+url.PathEscape(idOrName)+"/restore", nil)
}

// Backup triggers the on-demand snapshot (M4).
func (c *Client) Backup() (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/admin/backup", map[string]any{})
}

// ---------------------------------------------------------------------------
// Machines faces (M3 heartbeat wiring).

// The machines bodies are the shared common/api wire types.
type (
	MachineHeartbeat       = api.MachineHeartbeat
	MachineHeartbeatResult = api.MachineHeartbeatResult
	MachineStatus          = api.MachineStatus
	MachinesList           = api.MachinesList
)

// Heartbeat posts one machine heartbeat (upsert: first call registers). It
// is a SIGNED machine-face request: the server accepts a beat only from the
// machine's operator presenting its bound key, so the client proves
// possession with the identity SetMachineIdentity installed (the daemon
// installs it in Run before any lane starts). A client without one gets the
// existing AUTH-401 "machine identity is not loaded".
func (c *Client) Heartbeat(req MachineHeartbeat) (*MachineHeartbeatResult, error) {
	var out MachineHeartbeatResult
	if err := c.SignedDo("POST", "/api/v1/machines/heartbeat", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListMachinesRaw reads the machines liveness face undecoded (--json
// passthrough: the server body byte-for-byte).
func (c *Client) ListMachinesRaw() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/machines", nil)
}

// ---------------------------------------------------------------------------
// v1.5 session model client (reference.md §3).

// SessionClaim performs the CAS claim: set the session only if the WI is
// queued and unheld (M1 joint gate). A repeat with the same session
// secret answers the same claim while that session holds the WI (D4).
func (c *Client) SessionClaim(req api.SessionClaimRequest) (*api.SessionClaimResponse, error) {
	var out api.SessionClaimResponse
	if err := c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(req.WorkItemID)+"/claim", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// SessionAttach resumes a paused WI under the same session (M3).
func (c *Client) SessionAttach(wi string, req api.SessionAttachRequest) (*api.SessionClaimResponse, error) {
	var out api.SessionClaimResponse
	if err := c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/session-attach", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// ForceEndSession is the admin/maintainer recovery door: it ends the held
// session (WI running|paused -> queued, old secret fenced); any daemon then
// claims the WI normally. Authorization is server-side (admin or project
// maintainer).
func (c *Client) ForceEndSession(wi, reason string) error {
	return c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/force-end-session",
		api.ForceEndSessionRequest{Reason: reason}, nil)
}

// SessionVerify is the compare-only holder check (B3: no secret echo).
func (c *Client) SessionVerify(wi, sessionID string) (*api.SessionVerifyResponse, error) {
	var out api.SessionVerifyResponse
	req := api.SessionVerifyRequest{SessionID: sessionID}
	if err := c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/session-verify", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// SessionEnd is the session-fenced terminal verdict (and the paused
// transition — the merge amend).
func (c *Client) SessionEnd(wi string, req api.SessionEndRequest) error {
	return c.Do("POST", "/api/v1/work-items/"+escapeWorkItemRef(wi)+"/session-end", req, nil)
}

// ResumeParkedWorkItem is the parked work item's hub door: to ready
// (another round, the owner's immediate re-claim; the daemon then
// re-establishes execution over the parked capsule) or to draft (a new
// direction). AcceptLostWork also clears the parked seal. Authorization
// is server-side (the reporter, a project maintainer, an admin, or the
// current operator of the machine that last held the work item as a
// project writer or maintainer).
func (c *Client) ResumeParkedWorkItem(idOrSlug string, req api.ResumeParkedRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"/resume-parked", req)
}

// TransitionWorkItem is the preparation door: draft, needs_owner and
// ready move among themselves, compare-and-set on req.From.
func (c *Client) TransitionWorkItem(idOrSlug string, req api.TransitionRequest) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/work-items/"+escapeWorkItemRef(idOrSlug)+"/transition", req)
}

// ---------------------------------------------------------------------------
// machine face (signed client half)

// SetMachineIdentity binds the daemon's Ed25519 key and machine id to this
// client. The signer is immutable for the process lifetime.
func (c *Client) SetMachineIdentity(machineID string, key ed25519.PrivateKey) {
	c.MachineID = machineID
	c.MachineKey = key
}

// SignedDo performs one machine-face request: the Bearer key PLUS the four
// X-PF-* headers over METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID\nNONCE.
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
	// The server verifies the decoded request path (r.URL.Path): a work
	// item's slug escapes its '#' on the wire, so the signature covers the
	// unescaped path.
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

// Inbox long-polls the signed holder feed.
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

// AnswerQuery answers one pending query from the holder inbox.
func (c *Client) AnswerQuery(qid string, body api.QueryAnswerBody) error {
	return c.SignedDo("POST", "/api/v1/queries/"+url.PathEscape(qid)+"/answer", body, nil)
}

// ProgressQuery asks aihub to relay a progress (or artifact) query.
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

// RekeyMachine is the admin-only public-key rebind.
func (c *Client) RekeyMachine(machineID, publicKey string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/machines/"+url.PathEscape(machineID)+"/rekey", api.RekeyRequest{PublicKey: publicKey})
}

// SendMessage posts one user-to-user message.
func (c *Client) SendMessage(req api.SendMessage) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/messages", req)
}

// ListConversations lists the caller's conversations.
func (c *Client) ListConversations() (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/conversations", nil)
}

// GetConversation reads one conversation row (its members included).
func (c *Client) GetConversation(convID string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/conversations/"+url.PathEscape(convID), nil)
}

// CreateGroup creates one named group conversation with the caller as
// its creator.
func (c *Client) CreateGroup(req api.CreateGroup) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/conversations", req)
}

// AddGroupMembers adds human users to a group (its creator only).
func (c *Client) AddGroupMembers(convID string, members []string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/conversations/"+url.PathEscape(convID)+"/members", api.AddMembers{Members: members})
}

// LeaveGroup removes the caller from a group.
func (c *Client) LeaveGroup(convID string) (json.RawMessage, error) {
	return c.raw("POST", "/api/v1/conversations/"+url.PathEscape(convID)+"/leave", nil)
}

// DeleteGroup deletes a group with its messages and member rows (its
// creator only).
func (c *Client) DeleteGroup(convID string) (json.RawMessage, error) {
	return c.raw("DELETE", "/api/v1/conversations/"+url.PathEscape(convID), nil)
}

// ProjectContacts reads one project's member face: the caller's human
// co-members as id + display name.
func (c *Client) ProjectContacts(project string) ([]api.ProjectMemberContact, error) {
	return c.projectContacts(context.Background(), project, "")
}

// ProjectContactsWithCaller reads the same member face with the caller's
// own row kept (include_caller=true): the daemon's spawn-time reporter
// resolution, where the caller is the daemon key's owner; ctx bounds the
// read.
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

// ListMessages reads one conversation's history.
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

// GetMessage reads one message.
func (c *Client) GetMessage(id string) (json.RawMessage, error) {
	return c.raw("GET", "/api/v1/messages/"+url.PathEscape(id), nil)
}

// Acknowledge advances the caller's read cursor and answers the server
// payload unchanged (the CLI's --json passthrough).
func (c *Client) Acknowledge(convID string, seq int64) (json.RawMessage, error) {
	return c.send(context.Background(), "POST", "/api/v1/messages/ack", api.AckMessage{ConversationID: convID, Seq: seq})
}

// DeliverMessage advances the caller's machine delivery cursor only.
func (c *Client) DeliverMessage(convID string, seq int64) error {
	return c.Do("POST", "/api/v1/messages/delivered", api.AckMessage{ConversationID: convID, Seq: seq}, nil)
}

// SetAPIKey swaps the credential every later request carries (a running
// Cell's same-identity key rotation, applied once the Cell is idle).
func (c *Client) SetAPIKey(key string) {
	c.keyMu.Lock()
	c.APIKey = key
	c.keyMu.Unlock()
}
