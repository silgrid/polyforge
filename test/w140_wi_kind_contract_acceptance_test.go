// carries: internal/aihub/core/workitem.go, internal/aihub/core/owner.go, internal/aihub/core/queue.go, internal/aihub/core/session.go

package test

import (
	"encoding/json"
	"testing"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

func w140Setup(t *testing.T, name string) *v1Install {
	t.Helper()
	inst := newV1Install(t)
	if _, err := inst.client.CreateProject(aihubclient.ProjectCreateRequest{
		Name: name, Description: "w140 acceptance scratch",
	}); err != nil {
		t.Fatalf("create project %s: %v", name, err)
	}
	return inst
}

func w140Create(t *testing.T, inst *v1Install, project, goal string, bundle, parent *string) string {
	t.Helper()
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{
		Project:    project,
		Goal:       goal,
		BundleName: bundle,
		ParentID:   parent,
	})
	if err != nil {
		t.Fatalf("create work item (%s): %v", goal, err)
	}
	raw = handOver(t, inst.client, raw)
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatalf("create work item answer: %v (%s)", err, raw)
	}
	return wi.ID
}

func w140View(t *testing.T, inst *v1Install, id string) map[string]any {
	t.Helper()
	raw, err := inst.client.GetWorkItemRaw(id)
	if err != nil {
		t.Fatalf("get work item %s: %v", id, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("get work item %s answer: %v (%s)", id, err, raw)
	}
	return m
}

func w140Queue(t *testing.T, inst *v1Install, project string) map[string]any {
	t.Helper()
	raw, err := inst.client.ReadyQueueRaw(project)
	if err != nil {
		t.Fatalf("ready queue %s: %v", project, err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("ready queue %s answer: %v (%s)", project, err, raw)
	}
	return m
}

func w140ClaimEnd(t *testing.T, inst *v1Install, id, status string) {
	t.Helper()
	req := sessionClaimReq(id)
	if _, err := inst.client.SessionClaim(req); err != nil {
		t.Fatalf("claim %s: %v", id, err)
	}
	if status == api.StatusDone {
		if err := inst.client.SessionEnd(id, api.SessionEndRequest{
			SessionID: req.SessionID, Status: api.StatusWrapping,
		}); err != nil {
			t.Fatalf("session-end %s (wrapping): %v", id, err)
		}
	}
	if err := inst.client.SessionEnd(id, api.SessionEndRequest{
		SessionID: req.SessionID, Status: status,
	}); err != nil {
		t.Fatalf("session-end %s (%s): %v", id, status, err)
	}
}

func w140SegIDs(m map[string]any, key string) []string {
	arr, ok := m[key].([]any)
	if !ok {
		return nil
	}
	var ids []string
	for _, e := range arr {
		if obj, ok := e.(map[string]any); ok {
			if id, ok := obj["id"].(string); ok {
				ids = append(ids, id)
			}
		}
	}
	return ids
}
