package aihubclient

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
)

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
