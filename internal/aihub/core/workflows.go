package core

// workflows.go — the AIHub workflow registry (polyforge#286 dev.31
// REG-HUB): public workflows (global names, an original publisher, a
// tombstone status), their immutable versions (an archive and its
// manifest), the lane installs (one per AIHub), the schedule installs (per
// project), the validation of a work item's lane_pin and the anonymous
// market's reads. The wire contract is internal/common/api/workflows.go.
//
// AIHub never parses a lane. A publish is checked for the name rule, the
// archive's shape (the authoring layout, workflow.yaml present, the
// limits), its hash against the declared content hash, the publisher's
// right, version monotonicity and the optimistic lock (base); the lane's
// own validity is the publishing client's (validate + check) and the
// claiming host's (strict load).
//
// The archive is the lane directory's files sorted by path (byte order),
// each `<len>:<path>\0<len>:` then the bytes, lengths in canonical
// decimal: the input of a capsule snapshot's content hash
// (packages/pf-core/src/workflow/snapshot.ts), so its sha256 is the lane
// directory's content hash. packages/pf-core/src/aihub/workflowarchive.ts
// is the TS codec of the same format.
//
// Identity checks that need no row (a human user, a key not scoped to a
// project, the lane install's right) are the server's
// (server/workflows.go); the ones that need the row (the original
// publisher, the admin's delete) are here. Every workflow is visible to
// every key of the AIHub: a lane installed once is choosable in every
// project, so hiding its name from some of them would only hide what runs.

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

// Viewer is the caller's roles, read by the server before any registry
// call: the store has one connection, so nothing is looked up while a
// registry transaction holds it.
type Viewer struct {
	// Admin: a global admin.
	Admin bool
	// Scope is the api key's project scope ("" = unscoped).
	Scope string
	// Roles maps each project the user is a member of to its role.
	Roles map[string]string
}

// InstallsLanes answers whether the viewer may install, upgrade or
// uninstall a lane for the whole AIHub: an admin, or the maintainer of any
// project, with a key not scoped to one project (what runs on every
// member's host is installed by a maintainer).
func (v Viewer) InstallsLanes() bool {
	if v.Scope != "" {
		return false
	}
	if v.Admin {
		return true
	}
	for _, role := range v.Roles {
		if role == "maintainer" {
			return true
		}
	}
	return false
}

// repinProjects answers the projects whose unclaimed work items an install
// by the viewer re-pins: nil for every project (an admin), else the ones
// it maintains — a maintainer moves no other project's work items.
func (v Viewer) repinProjects() []string {
	if v.Admin {
		return nil
	}
	out := []string{}
	for project, role := range v.Roles {
		if role == "maintainer" {
			out = append(out, project)
		}
	}
	return out
}

// RegistryManager is the workflow registry's persistence.
type RegistryManager struct {
	db *DB
}

func NewRegistryManager(db *DB) *RegistryManager { return &RegistryManager{db: db} }

// workflowFileName is one file name segment of the authoring layout (the
// workflow editor's rule, apps/workstation/service/workflows.ts).
const workflowFileName = `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`

// workflowLayout is the authoring layout: the paths a version may carry.
var workflowLayout = regexp.MustCompile(`^(workflow\.yaml|README\.md|(steps|skills|fragments)/` + workflowFileName +
	`\.md|tests/` + workflowFileName + `\.yaml|scripts/` + workflowFileName + `\.py)$`)

// scheduleLayout is a schedule's layout: its definition, a README and its
// check scripts.
var scheduleLayout = regexp.MustCompile(`^(schedule\.yaml|README\.md|scripts/` + workflowFileName + `\.(py|sh))$`)

// archiveLayout answers kind's layout rule, its definition file and the
// layout's wording in a refusal.
func archiveLayout(kind string) (*regexp.Regexp, string, string) {
	if kind == api.WorkflowKindSchedule {
		return scheduleLayout, "schedule.yaml", "schedule.yaml, README.md, scripts/<file>.py|.sh"
	}
	return workflowLayout, "workflow.yaml", "workflow.yaml, README.md, steps|skills|fragments/<file>.md, tests/<file>.yaml, scripts/<file>.py"
}

// kindOf answers a request's kind ("" is a lane), CORE-400 for any other.
func kindOf(kind string) (string, error) {
	switch kind {
	case "", api.WorkflowKindLane:
		return api.WorkflowKindLane, nil
	case api.WorkflowKindSchedule:
		return kind, nil
	}
	return "", Fail(api.ErrCoreBadInput, "", "kind %q: want lane or schedule", kind)
}

// ParseWorkflowArchive reads an archive strictly — canonical lengths,
// paths strictly ascending, every path in the authoring layout,
// workflow.yaml present — and answers its manifest and file bytes summed.
// A malformed archive is CORE-400; one over a limit (file count, one
// file's bytes, the bytes summed) CORE-413.
func ParseWorkflowArchive(archive []byte) ([]api.WorkflowFile, int64, error) {
	return parseArchive(archive, api.WorkflowKindLane)
}

// parseArchive is ParseWorkflowArchive under kind's layout.
func parseArchive(archive []byte, kind string) ([]api.WorkflowFile, int64, error) {
	layout, defFile, layoutText := archiveLayout(kind)
	var files []api.WorkflowFile
	var total int64
	at := 0
	prev := ""
	for at < len(archive) {
		plen, next, err := archiveLength(archive, at)
		if err != nil {
			return nil, 0, err
		}
		if plen == 0 || next+plen >= len(archive) {
			return nil, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: a path overruns the archive at byte %d", at)
		}
		path := string(archive[next : next+plen])
		if archive[next+plen] != 0 {
			return nil, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: no NUL after %q", path)
		}
		blen, b0, err := archiveLength(archive, next+plen+1)
		if err != nil {
			return nil, 0, err
		}
		if b0+blen > len(archive) {
			return nil, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: %q's bytes overrun the archive", path)
		}
		if len(files) > 0 && prev >= path {
			return nil, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: %q is out of order or repeated", path)
		}
		if !layout.MatchString(path) {
			return nil, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: %q is outside the authoring layout (%s)", path, layoutText)
		}
		if len(files) == api.WorkflowMaxFiles {
			return nil, 0, Fail(api.ErrCoreTooLarge, "", "workflow archive: more than %d files", api.WorkflowMaxFiles)
		}
		if blen > api.WorkflowMaxFileBytes {
			return nil, 0, Fail(api.ErrCoreTooLarge, "", "workflow archive: %s is %d bytes, one file carries at most %d", path, blen, api.WorkflowMaxFileBytes)
		}
		total += int64(blen)
		if total > api.WorkflowMaxBytes {
			return nil, 0, Fail(api.ErrCoreTooLarge, "", "workflow archive: the files sum to more than %d bytes", api.WorkflowMaxBytes)
		}
		sum := sha256.Sum256(archive[b0 : b0+blen])
		files = append(files, api.WorkflowFile{Path: path, Size: int64(blen), SHA256: hex.EncodeToString(sum[:])})
		prev = path
		at = b0 + blen
	}
	found := false
	for _, f := range files {
		found = found || f.Path == defFile
	}
	if !found {
		return nil, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: %s is missing", defFile)
	}
	return files, total, nil
}

// archiveLength reads one canonical decimal length at archive[at] up to
// its ':' and answers it and the index after the ':'.
func archiveLength(archive []byte, at int) (int, int, error) {
	i := at
	for i < len(archive) && archive[i] >= '0' && archive[i] <= '9' && i-at < 10 {
		i++
	}
	if i == at || i >= len(archive) || archive[i] != ':' {
		return 0, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: a malformed length at byte %d", at)
	}
	text := string(archive[at:i])
	if len(text) > 1 && text[0] == '0' {
		return 0, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: a non-canonical length at byte %d", at)
	}
	n, err := strconv.Atoi(text)
	if err != nil {
		return 0, 0, Fail(api.ErrCoreBadInput, "", "workflow archive: a malformed length at byte %d", at)
	}
	return n, i + 1, nil
}

// WorkflowArchiveHash answers the archive's content hash, "sha256:<hex>".
func WorkflowArchiveHash(archive []byte) string {
	sum := sha256.Sum256(archive)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// versionCols reads a version row without its archive and manifest.
const versionCols = `name, version, content_hash, contract, built_against, size, policy_summary, published_at`

func scanVersion(scan func(dest ...any) error) (api.WorkflowVersion, error) {
	var v api.WorkflowVersion
	var policy sql.NullString
	if err := scan(&v.Name, &v.Version, &v.ContentHash, &v.Contract, &v.BuiltAgainst, &v.Size, &policy, &v.PublishedAt); err != nil {
		return v, err
	}
	if policy.Valid {
		v.PolicySummary = json.RawMessage(policy.String)
	}
	return v, nil
}

// workflowCols reads a workflow row with its publisher's display name and
// its newest version number.
const workflowCols = `w.name, COALESCE(k.kind,'lane'), w.publisher_user_id, COALESCE(u.display_name,''), w.derived_from, w.status,
	w.created_at, w.deleted_at, w.deleted_by, COALESCE((SELECT MAX(version) FROM workflow_versions v WHERE v.name=w.name), 0)`

const workflowFrom = ` FROM workflows w LEFT JOIN workflow_kinds k ON k.name = w.name
	LEFT JOIN users u ON u.id = w.publisher_user_id`

func scanWorkflow(scan func(dest ...any) error) (api.Workflow, error) {
	var w api.Workflow
	var derived, deletedAt, deletedBy sql.NullString
	if err := scan(&w.Name, &w.Kind, &w.PublisherUserID, &w.PublisherName, &derived, &w.Status,
		&w.CreatedAt, &deletedAt, &deletedBy, &w.LatestVersion); err != nil {
		return w, err
	}
	w.DerivedFrom = nullStringPtr(derived)
	w.DeletedAt = nullStringPtr(deletedAt)
	w.DeletedBy = nullStringPtr(deletedBy)
	return w, nil
}

// latestOf answers the newest version of name (no files); nil when none.
func latestOf(q queryRower, name string, latest int64) (*api.WorkflowVersion, error) {
	if latest == 0 {
		return nil, nil
	}
	v, err := scanVersion(q.QueryRow(`SELECT `+versionCols+` FROM workflow_versions WHERE name=?1 AND version=?2`, name, latest).Scan)
	if err != nil {
		return nil, err
	}
	return &v, nil
}

// Catalog answers the active workflows of kind by name, each with its
// newest version; includeDeleted adds the tombstones.
func (m *RegistryManager) Catalog(kind string, includeDeleted bool) (*api.WorkflowCatalog, error) {
	kind, err := kindOf(kind)
	if err != nil {
		return nil, err
	}
	q := `SELECT ` + workflowCols + workflowFrom + ` WHERE COALESCE(k.kind,'lane')=?1`
	if !includeDeleted {
		q += ` AND w.status='active'`
	}
	rows, err := m.db.Query(q+` ORDER BY w.name`, kind)
	if err != nil {
		return nil, err
	}
	var out []api.Workflow
	for rows.Next() {
		w, err := scanWorkflow(rows.Scan)
		if err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, w)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		if out[i].Latest, err = latestOf(m.db, out[i].Name, out[i].LatestVersion); err != nil {
			return nil, err
		}
	}
	if out == nil {
		out = []api.Workflow{}
	}
	return &api.WorkflowCatalog{Kind: kind, Workflows: out}, nil
}

// loadWorkflow answers one workflow row (CORE-404 when the name is unknown).
func loadWorkflow(q queryRower, name string) (*api.Workflow, error) {
	w, err := scanWorkflow(q.QueryRow(`SELECT `+workflowCols+workflowFrom+` WHERE w.name=?1`, name).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow %q", name)
	}
	if err != nil {
		return nil, err
	}
	return &w, nil
}

// Workflow answers one workflow (a tombstone included) with every version
// ascending and its newest one.
func (m *RegistryManager) Workflow(name string) (*api.Workflow, error) {
	w, err := loadWorkflow(m.db, name)
	if err != nil {
		return nil, err
	}
	rows, err := m.db.Query(`SELECT `+versionCols+` FROM workflow_versions WHERE name=?1 ORDER BY version`, name)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		v, err := scanVersion(rows.Scan)
		if err != nil {
			return nil, err
		}
		w.Versions = append(w.Versions, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if n := len(w.Versions); n > 0 {
		latest := w.Versions[n-1]
		w.Latest = &latest
	}
	return w, nil
}

// Version answers one version of a workflow, with its manifest; an
// unknown workflow answers as a missing version does.
func (m *RegistryManager) Version(name string, version int64) (*api.WorkflowVersion, error) {
	if _, err := loadWorkflow(m.db, name); err != nil {
		if isNotFound(err) {
			return nil, Fail(api.ErrCoreNotFound, "", "workflow %s@v%d", name, version)
		}
		return nil, err
	}
	return versionWithFiles(m.db, name, version)
}

func versionWithFiles(q queryRower, name string, version int64) (*api.WorkflowVersion, error) {
	var manifest string
	var policy sql.NullString
	v := api.WorkflowVersion{}
	err := q.QueryRow(`SELECT `+versionCols+`, manifest FROM workflow_versions WHERE name=?1 AND version=?2`, name, version).
		Scan(&v.Name, &v.Version, &v.ContentHash, &v.Contract, &v.BuiltAgainst, &v.Size, &policy, &v.PublishedAt, &manifest)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow %s@v%d", name, version)
	}
	if err != nil {
		return nil, err
	}
	if policy.Valid {
		v.PolicySummary = json.RawMessage(policy.String)
	}
	if err := json.Unmarshal([]byte(manifest), &v.Files); err != nil {
		return nil, err
	}
	return &v, nil
}

// Archive answers the archive whose content hash is contentHash (an
// equal hash is an equal archive); a tombstone's versions included.
func (m *RegistryManager) Archive(contentHash string) ([]byte, error) {
	var archive []byte
	err := m.db.QueryRow(`SELECT archive FROM workflow_versions WHERE content_hash=?1 ORDER BY name LIMIT 1`, contentHash).Scan(&archive)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow archive %s", contentHash)
	}
	return archive, err
}

// Publish stores one new version of name, published by publisher (the
// server already required a human user with an unscoped key, and the lane
// install's right when req.Install): base 0 creates the name — a lane with
// Install installed for the whole AIHub in the same transaction — and
// base N adds N+1 when N is the newest and publisher is the original
// publisher.
func (m *RegistryManager) Publish(name string, req api.WorkflowPublishRequest, publisher string) (*api.WorkflowVersion, error) {
	if !api.WorkflowNameRe.MatchString(name) {
		return nil, Fail(api.ErrCoreBadInput, "", "workflow name %q: want ^[a-z][a-z0-9-]{0,39}$", name)
	}
	if !api.WorkflowHashRe.MatchString(req.ContentHash) {
		return nil, Fail(api.ErrCoreBadInput, "", "content_hash %q: want sha256:<64 lowercase hex>", req.ContentHash)
	}
	if req.Contract <= 0 {
		return nil, Fail(api.ErrCoreBadInput, "", "contract must be the lane's workflow contract (a positive integer)")
	}
	if req.Base < 0 {
		return nil, Fail(api.ErrCoreBadInput, "", "base must be 0 (a new name) or the newest version read")
	}
	if _, err := kindOf(req.Kind); err != nil {
		return nil, err
	}
	if req.DerivedFrom != nil && req.Base > 0 {
		return nil, Fail(api.ErrCoreBadInput, "", "derived_from is recorded with the name: only a base-0 publish carries it")
	}
	if req.Install && req.Base > 0 {
		return nil, Fail(api.ErrCoreBadInput, "", "install rides a new lane's first publish only: install a later version through PUT /api/v1/lane-installs/%s", name)
	}
	if k, _ := kindOf(req.Kind); req.Install && k != api.WorkflowKindLane {
		return nil, Fail(api.ErrCoreBadInput, "", "install installs a lane for the whole AIHub: a %s installs per project", k)
	}
	var policy any
	if p := bytes.TrimSpace(req.PolicySummary); len(p) > 0 && string(p) != "null" {
		if p[0] != '{' {
			return nil, Fail(api.ErrCoreBadInput, "", "policy_summary must be a JSON object or null")
		}
		policy = string(p)
	}
	// a new name takes the request's kind; a later version is the
	// workflow's own kind (immutable, so reading it outside the
	// transaction is safe), the request's only checked against it
	kind, _ := kindOf(req.Kind)
	if req.Base > 0 {
		var k sql.NullString
		if err := m.db.QueryRow(`SELECT kind FROM workflow_kinds WHERE name=?1`, name).Scan(&k); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		have := api.WorkflowKindLane
		if k.Valid {
			have = k.String
		}
		if req.Kind != "" && kind != have {
			return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowKindMismatch,
				"workflow %q is a %s: a %s publishes under another name", name, have, kind)
		}
		kind = have
	}
	files, size, err := parseArchive(req.Archive, kind)
	if err != nil {
		return nil, err
	}
	if got := WorkflowArchiveHash(req.Archive); got != req.ContentHash {
		return nil, Fail(api.ErrCoreBadInput, api.ReasonWorkflowHashMismatch,
			"the archive hashes to %s, not the declared %s", got, req.ContentHash)
	}
	manifest, _ := json.Marshal(files)

	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	now := Now()
	w, err := loadWorkflow(tx, name)
	var version int64
	switch {
	case err != nil && !isNotFound(err):
		return nil, err
	case err != nil: // a new name
		if req.Base != 0 {
			return nil, Fail(api.ErrCoreNotFound, "", "workflow %q (base %d names a version of a workflow that does not exist)", name, req.Base)
		}
		if _, err := tx.Exec(`INSERT INTO workflows(name, publisher_user_id, derived_from, status, created_at)
			VALUES (?1,?2,?3,'active',?4)`, name, publisher, nullableString(req.DerivedFrom), now); err != nil {
			return nil, err
		}
		if kind == api.WorkflowKindSchedule {
			if _, err := tx.Exec(`INSERT INTO workflow_kinds(name, kind) VALUES (?1,?2)`, name, kind); err != nil {
				return nil, err
			}
		}
		version = 1
	default:
		if req.Base == 0 {
			return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowNameTaken,
				"workflow %q exists (a name is never reused): publish a new version with its newest version as base, or clone it under a new name", name)
		}
		if w.PublisherUserID != publisher {
			return nil, Fail(api.ErrAuthForbidden, "",
				"only the original publisher adds a version to workflow %q: clone it under a new name", name)
		}
		if w.Status == api.WorkflowDeleted {
			return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowDeleted, "workflow %q is deleted: it takes no new version", name)
		}
		if req.Base != w.LatestVersion {
			return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowBaseStale,
				"base v%d is not workflow %q's newest version (v%d): read it again and publish on it", req.Base, name, w.LatestVersion)
		}
		var same int64
		err := tx.QueryRow(`SELECT version FROM workflow_versions WHERE name=?1 AND content_hash=?2`, name, req.ContentHash).Scan(&same)
		if err == nil {
			return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowSameContent,
				"the content equals workflow %q v%d: nothing to publish", name, same)
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		version = w.LatestVersion + 1
	}
	if _, err := tx.Exec(`INSERT INTO workflow_versions(name, version, content_hash, contract, built_against,
		manifest, archive, size, policy_summary, published_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)`,
		name, version, req.ContentHash, req.Contract, req.BuiltAgainst, string(manifest), req.Archive, size, policy, now); err != nil {
		return nil, err
	}
	if req.Install {
		if _, err := tx.Exec(`INSERT INTO lane_installs(name, version, installed_by, installed_at) VALUES (?1,1,?2,?3)`,
			name, publisher, now); err != nil {
			return nil, err
		}
	}
	v, err := versionWithFiles(tx, name, version)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return v, nil
}

// isNotFound reports a CORE-404.
func isNotFound(err error) bool {
	var ae *api.Error
	return errors.As(err, &ae) && ae.Code == api.ErrCoreNotFound
}

// Delete tombstones name, by its original publisher or a global admin. A
// tombstone deleted again answers as it stands.
func (m *RegistryManager) Delete(name, actor string, admin bool) (*api.Workflow, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	w, err := loadWorkflow(tx, name)
	if err != nil {
		return nil, err
	}
	if w.PublisherUserID != actor && !admin {
		return nil, Fail(api.ErrAuthForbidden, "", "only workflow %q's original publisher or an admin deletes it", name)
	}
	if w.Status != api.WorkflowDeleted {
		if _, err := tx.Exec(`UPDATE workflows SET status='deleted', deleted_at=?2, deleted_by=?3 WHERE name=?1`,
			name, Now(), actor); err != nil {
			return nil, err
		}
		if w, err = loadWorkflow(tx, name); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return w, nil
}

// installCols reads a schedule install row with its workflow's status,
// newest version and the installed version's content hash.
const installCols = `i.project_id, i.name, COALESCE(k.kind,'lane'), i.version, v.content_hash, i.installed_by, i.installed_at, w.status,
	(SELECT MAX(version) FROM workflow_versions x WHERE x.name=i.name)`

const installFrom = ` FROM workflow_installs i JOIN workflows w ON w.name=i.name
	JOIN workflow_versions v ON v.name=i.name AND v.version=i.version LEFT JOIN workflow_kinds k ON k.name=i.name`

func scanInstall(scan func(dest ...any) error) (api.WorkflowInstall, error) {
	var in api.WorkflowInstall
	err := scan(&in.ProjectID, &in.Name, &in.Kind, &in.Version, &in.ContentHash, &in.InstalledBy, &in.InstalledAt, &in.Status, &in.LatestVersion)
	return in, err
}

func loadInstall(q queryRower, projectID, name string) (*api.WorkflowInstall, error) {
	in, err := scanInstall(q.QueryRow(`SELECT `+installCols+installFrom+` WHERE i.project_id=?1 AND i.name=?2 AND k.kind IS NOT NULL`, projectID, name).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow %q is not installed in the project", name)
	}
	if err != nil {
		return nil, err
	}
	return &in, nil
}

// laneInstallCols reads a lane install row the way scanInstall reads a
// schedule's, with an empty project.
const laneInstallCols = `'', i.name, 'lane', i.version, v.content_hash, i.installed_by, i.installed_at, w.status,
	(SELECT MAX(version) FROM workflow_versions x WHERE x.name=i.name)`

const laneInstallFrom = ` FROM lane_installs i JOIN workflows w ON w.name=i.name
	JOIN workflow_versions v ON v.name=i.name AND v.version=i.version`

func loadLaneInstall(q queryRower, name string) (*api.WorkflowInstall, error) {
	in, err := scanInstall(q.QueryRow(`SELECT `+laneInstallCols+laneInstallFrom+` WHERE i.name=?1`, name).Scan)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "lane %q is not installed", name)
	}
	if err != nil {
		return nil, err
	}
	return &in, nil
}

// Installs answers one project's schedule installs by name. A lane is not
// installed per project: asking for lanes is CORE-400 naming the route
// that answers them.
func (m *RegistryManager) Installs(projectID, kind string) (*api.WorkflowInstallsList, error) {
	if kind != api.WorkflowKindSchedule {
		return nil, Fail(api.ErrCoreBadInput, "", "a project installs schedules only (?kind=schedule): lanes install for the whole AIHub, GET /api/v1/lane-installs")
	}
	rows, err := m.db.Query(`SELECT `+installCols+installFrom+` WHERE i.project_id=?1 AND k.kind=?2 ORDER BY i.name`, projectID, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.WorkflowInstall{}
	for rows.Next() {
		in, err := scanInstall(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, in)
	}
	return &api.WorkflowInstallsList{Kind: kind, Installs: out}, rows.Err()
}

// installTarget reads the workflow and the version an install names
// (version 0 = the newest), refusing a tombstone.
func installTarget(tx *sql.Tx, name string, version int64) (*api.Workflow, *api.WorkflowVersion, error) {
	if version < 0 {
		return nil, nil, Fail(api.ErrCoreBadInput, "", "version must be a published version (0 = the newest)")
	}
	w, err := loadWorkflow(tx, name)
	if err != nil {
		return nil, nil, err
	}
	if w.Status == api.WorkflowDeleted {
		return nil, nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowDeleted, "workflow %q is deleted: it takes no new install", name)
	}
	if version == 0 {
		version = w.LatestVersion
	}
	v, err := versionWithFiles(tx, name, version)
	if err != nil {
		return nil, nil, err
	}
	return w, v, nil
}

// Install installs, upgrades or moves the schedule name in projectID to
// req.Version (0 = the newest); a lane installs for the whole AIHub
// (InstallLane) and a schedule re-pins nothing.
func (m *RegistryManager) Install(projectID, name string, req api.WorkflowInstallRequest, actor string) (*api.WorkflowInstallResult, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	w, v, err := installTarget(tx, name, req.Version)
	if err != nil {
		return nil, err
	}
	if w.Kind == api.WorkflowKindLane {
		return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowKindMismatch,
			"workflow %q is a lane: lanes install for the whole AIHub (PUT /api/v1/lane-installs/%s)", name, name)
	}
	if req.RepinUnclaimed {
		return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowKindMismatch,
			"workflow %q is a %s: no work item is pinned to it, so there is nothing to re-pin", name, w.Kind)
	}
	if _, err := tx.Exec(`INSERT INTO workflow_installs(project_id, name, version, installed_by, installed_at)
		VALUES (?1,?2,?3,?4,?5)
		ON CONFLICT(project_id, name) DO UPDATE SET version=excluded.version, installed_by=excluded.installed_by,
		installed_at=excluded.installed_at`, projectID, name, v.Version, actor, Now()); err != nil {
		return nil, err
	}
	in, err := loadInstall(tx, projectID, name)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.WorkflowInstallResult{Install: *in, Repinned: []string{}}, nil
}

// Uninstall removes the schedule name's install from projectID and answers
// the removed row (CORE-404 when it is not installed).
func (m *RegistryManager) Uninstall(projectID, name string) (*api.WorkflowInstall, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	in, err := loadInstall(tx, projectID, name)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM workflow_installs WHERE project_id=?1 AND name=?2`, projectID, name); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return in, nil
}

// LaneInstalls answers the AIHub's lane installs by name.
func (m *RegistryManager) LaneInstalls() (*api.WorkflowInstallsList, error) {
	rows, err := m.db.Query(`SELECT ` + laneInstallCols + laneInstallFrom + ` ORDER BY i.name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []api.WorkflowInstall{}
	for rows.Next() {
		in, err := scanInstall(rows.Scan)
		if err != nil {
			return nil, err
		}
		out = append(out, in)
	}
	return &api.WorkflowInstallsList{Kind: api.WorkflowKindLane, Installs: out}, rows.Err()
}

// InstallLane installs, upgrades or moves the lane name to req.Version
// (0 = the newest) for every project of the AIHub; the server already
// required the lane install's right. With RepinUnclaimed the same
// transaction re-pins the work items pinned to the lane and still inside
// the R2 window (queued, never claimed, no claimed child of a bound
// parent) to the installed version, each with a lane_repinned event — in
// every project for an admin, in the ones see maintains otherwise.
func (m *RegistryManager) InstallLane(name string, req api.WorkflowInstallRequest, actor string, see Viewer) (*api.WorkflowInstallResult, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	w, v, err := installTarget(tx, name, req.Version)
	if err != nil {
		return nil, err
	}
	if w.Kind != api.WorkflowKindLane {
		return nil, Fail(api.ErrCoreConflict, api.ReasonWorkflowKindMismatch,
			"workflow %q is a %s: it installs per project (PUT /api/v1/projects/{id}/workflows/%s)", name, w.Kind, name)
	}
	now := Now()
	if _, err := tx.Exec(`INSERT INTO lane_installs(name, version, installed_by, installed_at) VALUES (?1,?2,?3,?4)
		ON CONFLICT(name) DO UPDATE SET version=excluded.version, installed_by=excluded.installed_by,
		installed_at=excluded.installed_at`, name, v.Version, actor, now); err != nil {
		return nil, err
	}
	repinned := []string{}
	if req.RepinUnclaimed {
		to := api.LanePin{Source: api.LaneSourcePublic, Name: name, Version: v.Version, Hash: v.ContentHash}
		if repinned, err = repinUnclaimedTx(tx, see.repinProjects(), to, actor, now); err != nil {
			return nil, err
		}
	}
	in, err := loadLaneInstall(tx, name)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &api.WorkflowInstallResult{Install: *in, Repinned: repinned}, nil
}

// UninstallLane removes the lane name's install and answers the removed
// row (CORE-404 when it is not installed). Work items pinned to it keep
// their pin; a new one can no longer choose it.
func (m *RegistryManager) UninstallLane(name string) (*api.WorkflowInstall, error) {
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	in, err := loadLaneInstall(tx, name)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`DELETE FROM lane_installs WHERE name=?1`, name); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return in, nil
}

// repinUnclaimedTx re-pins the work items pinned to to.Name at another
// version that are still inside the R2 window, in projects (nil = every
// project).
func repinUnclaimedTx(tx *sql.Tx, projects []string, to api.LanePin, actor, now string) ([]string, error) {
	if projects != nil && len(projects) == 0 {
		return []string{}, nil
	}
	q := `SELECT w.id, w.lane_pin, w.project_id FROM work_items w
		WHERE w.status IN ('draft','needs_owner','ready') AND w.session_hash IS NULL
		  AND json_extract(w.lane_pin, '$.source')='public' AND json_extract(w.lane_pin, '$.name')=?1
		  AND json_extract(w.lane_pin, '$.version')<>?2
		  AND NOT EXISTS (SELECT 1 FROM wi_events e WHERE e.work_item_id=w.id AND e.event_type='session_claimed')
		  AND NOT EXISTS (SELECT 1 FROM work_items c JOIN wi_events e ON e.work_item_id=c.id AND e.event_type='session_claimed'
		                  WHERE c.parent_id=w.id)
		ORDER BY w.project_id, w.seq`
	rows, err := tx.Query(q, to.Name, to.Version)
	if err != nil {
		return nil, err
	}
	in := map[string]bool{}
	for _, p := range projects {
		in[p] = true
	}
	type hit struct {
		id   string
		from api.LanePin
	}
	var hits []hit
	for rows.Next() {
		var h hit
		var raw, project string
		if err := rows.Scan(&h.id, &raw, &project); err != nil {
			rows.Close()
			return nil, err
		}
		if projects != nil && !in[project] {
			continue
		}
		_ = json.Unmarshal([]byte(raw), &h.from)
		hits = append(hits, h)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := []string{}
	for _, h := range hits {
		if err := writeLanePinTx(tx, h.id, &to, now); err != nil {
			return nil, err
		}
		if err := appendEventTx(tx, h.id, now, actor, "lane_repinned",
			map[string]any{"from": h.from, "to": to, "by": "install"}); err != nil {
			return nil, err
		}
		out = append(out, h.id)
	}
	return out, nil
}

// checkLanePinTx validates a work item's lane pin against its bundle name:
// the shape per source, the name equal to bundle, and a public pin naming
// an active workflow's version — with its hash — that is the AIHub's
// current install of the lane (an unknown workflow: CORE-409
// WORKFLOW_NOT_INSTALLED, a tombstone WORKFLOW_DELETED).
func checkLanePinTx(q queryRower, bundle any, pin *api.LanePin) error {
	name, _ := bundle.(string)
	if name == "" {
		return Fail(api.ErrCoreBadInput, "", "lane_pin needs a bundle_name: it pins the work item's lane")
	}
	if pin.Name != name {
		return Fail(api.ErrCoreBadInput, "", "lane_pin names %q, the work item's bundle_name is %q", pin.Name, name)
	}
	switch pin.Source {
	case api.LaneSourceBuiltin:
		if pin.Version != 0 || pin.Hash != "" {
			return Fail(api.ErrCoreBadInput, "", "a builtin lane_pin carries no version and no hash (the claiming host's Bundle decides)")
		}
		return nil
	case api.LaneSourceWorkspace:
		if pin.Version != 0 || !api.WorkflowHashRe.MatchString(pin.Hash) {
			return Fail(api.ErrCoreBadInput, "", "a workspace lane_pin carries a content hash (sha256:<hex>) and no version")
		}
		return nil
	case api.LaneSourcePublic:
	default:
		return Fail(api.ErrCoreBadInput, "", "lane_pin source %q: want builtin, workspace or public", pin.Source)
	}
	if pin.Version <= 0 || !api.WorkflowHashRe.MatchString(pin.Hash) {
		return Fail(api.ErrCoreBadInput, "", "a public lane_pin carries a version (≥ 1) and its content hash (sha256:<hex>)")
	}
	w, err := loadWorkflow(q, pin.Name)
	if isNotFound(err) {
		// an unknown workflow is never installed: the same 409 as an
		// uninstalled one, so a claim carrying such a pin is never mistaken
		// for the claim route's missing-work-item CORE-404
		return Fail(api.ErrCoreConflict, api.ReasonWorkflowNotInstalled,
			"lane_pin names workflow %q, which does not exist: install a published workflow first (pf workflows install)", pin.Name)
	}
	if err != nil {
		return err
	}
	if w.Kind != api.WorkflowKindLane {
		return Fail(api.ErrCoreConflict, api.ReasonWorkflowKindMismatch,
			"lane_pin names workflow %q, a %s: a work item runs a lane", pin.Name, w.Kind)
	}
	if w.Status == api.WorkflowDeleted {
		return Fail(api.ErrCoreConflict, api.ReasonWorkflowDeleted, "workflow %q is deleted: a new work item cannot choose it", pin.Name)
	}
	var hash string
	var installed sql.NullInt64
	err = q.QueryRow(`SELECT v.content_hash, (SELECT i.version FROM lane_installs i WHERE i.name=?1)
		FROM workflow_versions v WHERE v.name=?1 AND v.version=?2`, pin.Name, pin.Version).Scan(&hash, &installed)
	if errors.Is(err, sql.ErrNoRows) {
		return Fail(api.ErrCoreConflict, "", "lane_pin names %s@v%d, a version that does not exist", pin.Name, pin.Version)
	}
	if err != nil {
		return err
	}
	if hash != pin.Hash {
		return Fail(api.ErrCoreConflict, "", "lane_pin's hash is not %s@v%d's content hash (%s)", pin.Name, pin.Version, hash)
	}
	if !installed.Valid || installed.Int64 != pin.Version {
		return Fail(api.ErrCoreConflict, api.ReasonWorkflowNotInstalled,
			"%s@v%d is not this AIHub's install of %q: install it first (pf workflows install)", pin.Name, pin.Version, pin.Name)
	}
	return nil
}

// writeLanePinTx stores pin (nil clears it) on the work item.
func writeLanePinTx(tx *sql.Tx, wiID string, pin *api.LanePin, now string) error {
	var v any
	if pin != nil {
		raw, _ := json.Marshal(pin)
		v = string(raw)
	}
	_, err := tx.Exec(`UPDATE work_items SET lane_pin=?1, updated_at=?2 WHERE id=?3`, v, now, wiID)
	return err
}

// parseLanePin decodes a stored lane_pin column (nil for NULL).
func parseLanePin(raw sql.NullString) *api.LanePin {
	if !raw.Valid || strings.TrimSpace(raw.String) == "" {
		return nil
	}
	var pin api.LanePin
	if json.Unmarshal([]byte(raw.String), &pin) != nil {
		return nil
	}
	return &pin
}

// backfillLanePinTx writes pin on a work item's FIRST claim when it has
// none (filed without one — not through a station); otherwise it writes
// nothing. The pin is checked as a create's.
func backfillLanePinTx(tx *sql.Tx, wiID string, pin *api.LanePin, now string) error {
	var bundle, current sql.NullString
	var claims int
	if err := tx.QueryRow(`SELECT bundle_name, lane_pin,
		(SELECT COUNT(*) FROM wi_events e WHERE e.work_item_id=w.id AND e.event_type='session_claimed')
		FROM work_items w WHERE id=?1`, wiID).Scan(&bundle, &current, &claims); err != nil {
		return err
	}
	if claims > 0 || current.Valid {
		return nil
	}
	if err := checkLanePinTx(tx, bundle.String, pin); err != nil {
		return err
	}
	return writeLanePinTx(tx, wiID, pin, now)
}

// Repin re-pins a BLOCKED work item's public lane pin to version of the
// same workflow (the explicit `pf resume --lane-version`; a tombstone's
// versions included, no install required: the owner's decision on one
// work item), recorded as a lane_repinned event.
func (m *WIManager) Repin(idOrSlug, actor string, req api.LaneRepinRequest) (*WIView, error) {
	if req.Version <= 0 {
		return nil, Fail(api.ErrCoreBadInput, "", "version must be a published version (≥ 1)")
	}
	id, err := m.Resolve(idOrSlug)
	if err != nil {
		return nil, err
	}
	tx, err := m.db.Begin()
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var status string
	var raw sql.NullString
	if err := tx.QueryRow(`SELECT status, lane_pin FROM work_items WHERE id=?1`, id).Scan(&status, &raw); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, Fail(api.ErrCoreNotFound, "", "work item %s", id)
		}
		return nil, err
	}
	if status != api.StatusParked {
		return nil, Fail(api.ErrCoreConflict, api.ReasonWorkItemNotParked,
			"only a parked work item is re-pinned (this one is %s): one in preparation takes a new pin through PATCH before its first claim", status)
	}
	from := parseLanePin(raw)
	if from == nil || from.Source != api.LaneSourcePublic {
		return nil, Fail(api.ErrCoreConflict, "", "only a public lane pin is re-pinned to another version")
	}
	if from.Version == req.Version {
		return nil, Fail(api.ErrCoreConflict, "", "the work item is already pinned to %s@v%d", from.Name, req.Version)
	}
	var hash string
	err = tx.QueryRow(`SELECT content_hash FROM workflow_versions WHERE name=?1 AND version=?2`, from.Name, req.Version).Scan(&hash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow %s@v%d", from.Name, req.Version)
	}
	if err != nil {
		return nil, err
	}
	to := api.LanePin{Source: api.LaneSourcePublic, Name: from.Name, Version: req.Version, Hash: hash}
	now := Now()
	if err := writeLanePinTx(tx, id, &to, now); err != nil {
		return nil, err
	}
	if err := appendEventTx(tx, id, now, actor, "lane_repinned", map[string]any{"from": from, "to": to, "by": "repin"}); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return m.load(id)
}

// MarketOpen answers whether an admin opened the market (no row: closed).
func (m *RegistryManager) MarketOpen() (bool, error) {
	var open int
	err := m.db.QueryRow(`SELECT open FROM workflow_market WHERE id=1`).Scan(&open)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return open == 1, err
}

// SetMarket opens or closes the market (the server already required an
// admin) and answers the new state.
func (m *RegistryManager) SetMarket(open bool, actor string) (*api.MarketState, error) {
	v := 0
	if open {
		v = 1
	}
	if _, err := m.db.Exec(`INSERT INTO workflow_market(id, open, changed_by, changed_at) VALUES (1,?1,?2,?3)
		ON CONFLICT(id) DO UPDATE SET open=excluded.open, changed_by=excluded.changed_by, changed_at=excluded.changed_at`,
		v, actor, Now()); err != nil {
		return nil, err
	}
	return &api.MarketState{Open: open}, nil
}

// marketGate refuses every market read while the market is closed.
func (m *RegistryManager) marketGate() error {
	open, err := m.MarketOpen()
	if err != nil {
		return err
	}
	if !open {
		return Fail(api.ErrCoreNotFound, api.ReasonMarketClosed, "this AIHub's workflow market is closed (its admin opens it: pf workflows market --open)")
	}
	return nil
}

// marketLane answers name as the market shows it: an active lane, else
// the unknown name's CORE-404 (a schedule and a tombstone are not listed).
func marketLane(q queryRower, name string) (*api.MarketWorkflow, error) {
	w, err := loadWorkflow(q, name)
	if err != nil {
		return nil, err
	}
	if w.Kind != api.WorkflowKindLane || w.Status != api.WorkflowActive {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow %q", name)
	}
	return &api.MarketWorkflow{Name: w.Name, PublisherName: w.PublisherName, CreatedAt: w.CreatedAt, LatestVersion: w.LatestVersion}, nil
}

// MarketCatalog answers the active lanes by name, each with its newest
// version.
func (m *RegistryManager) MarketCatalog() (*api.MarketCatalog, error) {
	if err := m.marketGate(); err != nil {
		return nil, err
	}
	cat, err := m.Catalog(api.WorkflowKindLane, false)
	if err != nil {
		return nil, err
	}
	out := []api.MarketWorkflow{}
	for _, w := range cat.Workflows {
		out = append(out, api.MarketWorkflow{Name: w.Name, PublisherName: w.PublisherName, CreatedAt: w.CreatedAt,
			LatestVersion: w.LatestVersion, Latest: w.Latest})
	}
	return &api.MarketCatalog{Workflows: out}, nil
}

// MarketWorkflow answers one active lane with every version ascending.
func (m *RegistryManager) MarketWorkflow(name string) (*api.MarketWorkflow, error) {
	if err := m.marketGate(); err != nil {
		return nil, err
	}
	mw, err := marketLane(m.db, name)
	if err != nil {
		return nil, err
	}
	w, err := m.Workflow(name)
	if err != nil {
		return nil, err
	}
	mw.Versions, mw.Latest = w.Versions, w.Latest
	return mw, nil
}

// MarketVersion answers one version of an active lane with its manifest.
func (m *RegistryManager) MarketVersion(name string, version int64) (*api.WorkflowVersion, error) {
	if err := m.marketGate(); err != nil {
		return nil, err
	}
	if _, err := marketLane(m.db, name); err != nil {
		if isNotFound(err) {
			return nil, Fail(api.ErrCoreNotFound, "", "workflow %s@v%d", name, version)
		}
		return nil, err
	}
	return versionWithFiles(m.db, name, version)
}

// MarketArchive answers the archive of a version of an active lane whose
// content hash is contentHash.
func (m *RegistryManager) MarketArchive(contentHash string) ([]byte, error) {
	if err := m.marketGate(); err != nil {
		return nil, err
	}
	var archive []byte
	err := m.db.QueryRow(`SELECT v.archive FROM workflow_versions v JOIN workflows w ON w.name=v.name
		LEFT JOIN workflow_kinds k ON k.name=v.name
		WHERE v.content_hash=?1 AND w.status='active' AND k.kind IS NULL ORDER BY v.name LIMIT 1`, contentHash).Scan(&archive)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "workflow archive %s", contentHash)
	}
	return archive, err
}
