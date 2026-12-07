package api

// workflows.go: the wire contract of the AIHub workflow registry
// (polyforge#286 dev.31 REG-HUB). AIHub stores the workflows users
// publish — names unique across the AIHub, a scope (global, or one
// project: owner 12-05), immutable versions, per-project installs — and a
// work item's pinned lane (lane_pin). A project workflow is visible only
// to that project's readers (members, viewers included, and a global
// admin); to anyone else every route answers what an unknown name gets
// (CORE-404). A scope only widens: project → global, by the original
// publisher. The built-in lanes
// never enter AIHub: they ship with the host Bundle. AIHub never parses a
// lane: it checks the content hash, the size and path limits, the name
// rule, the publisher's right, version monotonicity and the optimistic
// lock (base), nothing else.
//
// Routes (every one authenticated; none reachable by a step agent — a step
// process holds no AIHub key and the station's /aihub proxy refuses a step
// or task agent, DAEMON-403):
//
//	GET    /api/v1/workflows[?include_deleted=1][&kind=]  WorkflowCatalog
//	GET    /api/v1/workflows/{name}                      Workflow (+ versions)
//	GET    /api/v1/workflows/{name}/versions/{version}   WorkflowVersion (+ files)
//	GET    /api/v1/workflow-archives/{sha256 hex}        the archive bytes
//	POST   /api/v1/workflows/{name}/versions             WorkflowPublishRequest → WorkflowVersion
//	DELETE /api/v1/workflows/{name}                      Workflow (tombstoned)
//	POST   /api/v1/workflows/{name}/widen                Workflow (scope now global)
//	GET    /api/v1/projects/{id}/workflows[?kind=]       WorkflowInstallsList
//	PUT    /api/v1/projects/{id}/workflows/{name}        WorkflowInstallRequest → WorkflowInstallResult
//	DELETE /api/v1/projects/{id}/workflows/{name}        WorkflowInstall (the removed row)
//	POST   /api/v1/work-items/{id}/repin                 LaneRepinRequest → WorkItem
//
// plus lane_pin on the work-item create and PATCH bodies, on the claim
// body (the first claim's backfill) and on WorkItem.
//
// An AIHub that predates the registry — or a store without the v0.3.1
// schema — answers every registry route the router's plain-text 404.

import (
	"encoding/json"
	"regexp"
)

// Lane pin sources: a built-in lane (the claiming host's Bundle), a
// workspace-local lane (only a host mapping that workspace runs it) and a
// public workflow version from the registry.
const (
	LaneSourceBuiltin   = "builtin"
	LaneSourceWorkspace = "workspace"
	LaneSourcePublic    = "public"
)

// Workflow scopes: a global workflow is visible to every key; a project
// workflow belongs to exactly one project (Workflow.ProjectID), is visible
// to that project's readers only and installs there only. The scope
// belongs to the workflow, not to a version.
const (
	WorkflowScopeGlobal  = "global"
	WorkflowScopeProject = "project"
)

// Workflow kinds: a lane (workflow.yaml, what a work item runs) or a
// schedule (schedule.yaml, what a host runs on its clock). One name space
// and one set of routes keep both; every read answers one kind — lane
// unless the caller asks ?kind=schedule — so a reader that knows only
// lanes never meets a schedule, and the answer's kind echo tells a caller
// that asked for schedules whether this AIHub keeps them at all.
const (
	WorkflowKindLane     = "lane"
	WorkflowKindSchedule = "schedule"
)

// Workflow statuses: a deleted workflow is a tombstone — out of the
// catalog, not installable, not choosable by a new work item, its name
// never reused; its versions stay readable.
const (
	WorkflowActive  = "active"
	WorkflowDeleted = "deleted"
)

// The registry's per-version limits (one version = one lane directory in
// the authoring layout): the file bytes summed, the file count and one
// file's bytes. Over a limit answers CORE-413.
const (
	WorkflowMaxBytes     = 1 << 20
	WorkflowMaxFiles     = 200
	WorkflowMaxFileBytes = 256 << 10
)

// WorkflowNameRe is a public workflow's name — the lane name rule.
var WorkflowNameRe = regexp.MustCompile(`^[a-z][a-z0-9-]{0,39}$`)

// WorkflowHashRe is a content hash: "sha256:" and 64 lowercase hex digits.
var WorkflowHashRe = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// The refusal reasons the registry adds (api.Error extra.reason); every
// code is an existing one (CORE-400/403/404/409/413).
const (
	// ReasonWorkflowBaseStale: CORE-409, the publish's base is not the
	// workflow's newest version (re-read and publish again).
	ReasonWorkflowBaseStale = "WORKFLOW_BASE_STALE"
	// ReasonWorkflowNameTaken: CORE-409, base 0 names a workflow that
	// exists (deleted ones included: a name is never reused).
	ReasonWorkflowNameTaken = "WORKFLOW_NAME_TAKEN"
	// ReasonWorkflowDeleted: CORE-409, the workflow is a tombstone (no new
	// version, no install, no new pin).
	ReasonWorkflowDeleted = "WORKFLOW_DELETED"
	// ReasonWorkflowSameContent: CORE-409, the content equals an existing
	// version of the workflow (extra carries nothing more; the detail
	// names the version).
	ReasonWorkflowSameContent = "WORKFLOW_SAME_CONTENT"
	// ReasonWorkflowHashMismatch: CORE-400, the archive does not hash to
	// the declared content_hash.
	ReasonWorkflowHashMismatch = "WORKFLOW_HASH_MISMATCH"
	// ReasonWorkflowNotInstalled: CORE-409, a public pin names a workflow
	// version that is not the project's current install.
	ReasonWorkflowNotInstalled = "WORKFLOW_NOT_INSTALLED"
	// ReasonWorkItemNotBlocked: CORE-409, an explicit repin on a work item
	// that is not blocked.
	ReasonWorkItemNotBlocked = "NOT_BLOCKED"
	// ReasonWorkflowProjectScoped: CORE-409, an install of a project
	// workflow into another project (it installs in its own project only).
	ReasonWorkflowProjectScoped = "WORKFLOW_PROJECT_SCOPED"
	// ReasonWorkflowKindMismatch: CORE-409, a lane's use of a schedule (a
	// lane pin, a repin, re-pinning on install) or a later version of
	// another kind than the workflow's.
	ReasonWorkflowKindMismatch = "WORKFLOW_KIND_MISMATCH"
)

// LanePin is a work item's pinned lane: written when the work item binds
// its lane (create, or a PATCH inside the R2 window) and, for a work item
// created without one, once by its first claim; frozen at the first claim
// (the bundle_name rule); afterwards changed only by the explicit repin of
// a blocked work item. Name equals the work item's bundle_name. Version is
// set for a public pin only, Hash for a public and a workspace pin.
type LanePin struct {
	Source  string `json:"source"`
	Name    string `json:"name"`
	Version int64  `json:"version,omitempty"`
	Hash    string `json:"hash,omitempty"`
}

// WorkflowFile is one manifest entry of a version: the lane-relative slash
// path, its byte length and the sha256 hex of its bytes.
type WorkflowFile struct {
	Path   string `json:"path"`
	Size   int64  `json:"size"`
	SHA256 string `json:"sha256"`
}

// WorkflowVersion is one immutable published version. ContentHash is the
// sha256 of the version's archive — the length-prefixed path/bytes
// sequence a capsule snapshot's content hash reads, over the lane
// directory's own files ("sha256:<hex>"). Size is the file bytes summed.
// PolicySummary is the publisher's opaque per-step policy summary (AIHub
// stores it, never parses it). Files (the manifest) is served by the
// single-version read and the publish answer only.
type WorkflowVersion struct {
	Name          string          `json:"name"`
	Version       int64           `json:"version"`
	ContentHash   string          `json:"content_hash"`
	Contract      int64           `json:"contract"`
	BuiltAgainst  string          `json:"built_against,omitempty"`
	Size          int64           `json:"size"`
	PolicySummary json.RawMessage `json:"policy_summary,omitempty"`
	PublishedAt   string          `json:"published_at"`
	Files         []WorkflowFile  `json:"files,omitempty"`
}

// Workflow is one published workflow: its AIHub-unique name, its kind, original
// publisher (user id and display name), the derivation record of a clone,
// its status, its scope (global, or project with the project's id and
// name) and its newest version. Latest (no files) rides the catalog and
// the detail read; Versions (ascending, no files) rides the detail read
// only.
type Workflow struct {
	Name            string            `json:"name"`
	Kind            string            `json:"kind"`
	PublisherUserID string            `json:"publisher_user_id"`
	PublisherName   string            `json:"publisher_name,omitempty"`
	DerivedFrom     *string           `json:"derived_from"`
	Status          string            `json:"status"`
	Scope           string            `json:"scope"`
	ProjectID       string            `json:"project_id,omitempty"`
	ProjectName     string            `json:"project,omitempty"`
	CreatedAt       string            `json:"created_at"`
	DeletedAt       *string           `json:"deleted_at,omitempty"`
	DeletedBy       *string           `json:"deleted_by,omitempty"`
	LatestVersion   int64             `json:"latest_version"`
	Latest          *WorkflowVersion  `json:"latest,omitempty"`
	Versions        []WorkflowVersion `json:"versions,omitempty"`
}

// WorkflowCatalog is GET /api/v1/workflows[?kind=lane|schedule]: the
// active workflows of the kind (lane when unasked) the caller can see by
// name — every global one and the project workflows of
// the projects it reads (the tombstones too with ?include_deleted=1).
type WorkflowCatalog struct {
	Kind      string     `json:"kind"`
	Workflows []Workflow `json:"workflows"`
}

// WorkflowPublishRequest is POST /api/v1/workflows/{name}/versions. Kind
// (lane when empty) is fixed with the name: a later version carries the
// workflow's own or none (else CORE-409 WORKFLOW_KIND_MISMATCH), and the
// archive's layout is the kind's (workflow.yaml or schedule.yaml). Base
// is the newest version the publisher read: 0 creates the name (it must
// not exist), N adds version N+1 (N must be the newest — else CORE-409
// WORKFLOW_BASE_STALE). DerivedFrom (a clone's source,
// "builtin:<name>@<release>#<hash>" or "<name>@v<N>") is recorded with
// the name and refused on a later version. Scope is required with base 0
// — "global", or "project" with Project naming the project (name or id);
// a missing or unknown scope is CORE-400, there is no implicit global — and
// a project publish installs the new workflow in that project in the same
// transaction; a later version inherits the workflow's scope (Scope and
// Project omitted, or equal to it — else CORE-400). Archive is the
// version's archive (base64 on the wire); ContentHash its declared hash,
// checked.
type WorkflowPublishRequest struct {
	Base          int64           `json:"base"`
	Kind          string          `json:"kind,omitempty"`
	Scope         string          `json:"scope,omitempty"`
	Project       string          `json:"project,omitempty"`
	DerivedFrom   *string         `json:"derived_from,omitempty"`
	Contract      int64           `json:"contract"`
	BuiltAgainst  string          `json:"built_against,omitempty"`
	ContentHash   string          `json:"content_hash"`
	PolicySummary json.RawMessage `json:"policy_summary,omitempty"`
	Archive       []byte          `json:"archive"`
}

// WorkflowInstall is one project install: the project may choose the
// workflow at exactly this version for a new work item. Status and
// LatestVersion are the workflow's (LatestVersion > Version: a newer
// version exists; Status deleted: the author deleted it — no new pin).
type WorkflowInstall struct {
	ProjectID     string `json:"project_id"`
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	Version       int64  `json:"version"`
	ContentHash   string `json:"content_hash"`
	InstalledBy   string `json:"installed_by"`
	InstalledAt   string `json:"installed_at"`
	Status        string `json:"status"`
	LatestVersion int64  `json:"latest_version"`
}

// WorkflowInstallsList is GET /api/v1/projects/{id}/workflows
// [?kind=lane|schedule]: the project's installs of the kind (lane when
// unasked), by name.
type WorkflowInstallsList struct {
	Kind     string            `json:"kind"`
	Installs []WorkflowInstall `json:"installs"`
}

// WorkflowInstallRequest is PUT /api/v1/projects/{id}/workflows/{name}:
// install, upgrade or move to Version (0 = the newest). RepinUnclaimed
// also re-pins, in the same transaction, every work item of the project
// pinned to this workflow that is still inside the R2 window (queued,
// never claimed), each with a lane_repinned event.
type WorkflowInstallRequest struct {
	Version        int64 `json:"version,omitempty"`
	RepinUnclaimed bool  `json:"repin_unclaimed,omitempty"`
}

// WorkflowInstallResult answers the install: the install row and the ids
// of the work items it re-pinned (empty without repin_unclaimed).
type WorkflowInstallResult struct {
	Install  WorkflowInstall `json:"install"`
	Repinned []string        `json:"repinned"`
}

// LaneRepinRequest is POST /api/v1/work-items/{id}/repin: the explicit
// re-pin of a BLOCKED work item's public lane pin to another version of
// the same workflow (`pf resume --lane-version`), recorded as a
// lane_repinned event.
type LaneRepinRequest struct {
	Version int64 `json:"version"`
}
