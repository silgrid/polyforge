package aihubclient

import (
	"encoding/json"
	"net/url"
	"strconv"

	"github.com/silgrid/polyforge/internal/common/api"
)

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
