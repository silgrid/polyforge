package core

// The project repos one work item declares it works in, frozen at create: a
// changed inventory means a new work item. Its claim clones only those.
//
// Only names are accepted. The claiming daemon clones with the machine's git
// credentials, so every URL comes from projects.repos at claim time, never from
// the filer; any other key is refused at create instead of being stored.

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

type RepoDecl struct {
	Name string `json:"name"`
}

// RepoInventoryInput keeps the entries raw, so a key other than name is refused
// rather than silently dropped.
type RepoInventoryInput []map[string]json.RawMessage

const maxRepoInventory = 8

// resolveRepoInventory answers the inventory to freeze, nil when none was
// declared.
func resolveRepoInventory(in RepoInventoryInput, projectRepos []api.ProjectRepo) ([]RepoDecl, error) {
	if len(in) == 0 {
		return nil, nil
	}
	if len(in) > maxRepoInventory {
		return nil, Fail(api.ErrCoreBadInput, "", "repo_inventory allows 1..8 entries")
	}
	inProject := map[string]bool{}
	for _, pr := range projectRepos {
		inProject[pr.Name] = true
	}
	out := make([]RepoDecl, 0, len(in))
	seen := map[string]bool{}
	for _, entry := range in {
		var name string
		if raw, ok := entry["name"]; !ok || json.Unmarshal(raw, &name) != nil || strings.TrimSpace(name) == "" {
			return nil, Fail(api.ErrCoreBadInput, "", "every repo_inventory entry needs a string name")
		}
		name = strings.TrimSpace(name)
		if _, ok := entry["url"]; ok {
			return nil, Fail(api.ErrCoreBadInput, "INVENTORY_URL_NOT_ALLOWED",
				"repo %q: url is not accepted; name a project repo (its url comes from the project)", name)
		}
		if _, ok := entry["subdir"]; ok {
			return nil, Fail(api.ErrCoreBadInput, "INVENTORY_SUBDIR_UNSUPPORTED",
				"repo %q: subdir is not supported; omit it", name)
		}
		if len(entry) != 1 {
			return nil, Fail(api.ErrCoreBadInput, "", "repo %q: unknown repo_inventory key (entries are {name})", name)
		}
		if seen[name] {
			return nil, Fail(api.ErrCoreBadInput, "INVENTORY_DUPLICATE_NAME", "duplicate inventory name %q", name)
		}
		seen[name] = true
		if !inProject[name] {
			return nil, Fail(api.ErrCoreBadInput, "REPO_NOT_IN_PROJECT",
				"repo %q is not one of the project's repos", name)
		}
		out = append(out, RepoDecl{Name: name})
	}
	return out, nil
}

func repoInventoryJSON(inv []RepoDecl) (any, error) {
	if len(inv) == 0 {
		return nil, nil
	}
	b, err := json.Marshal(inv)
	if err != nil {
		return nil, err
	}
	return string(b), nil
}

func repoInventoryOf(q queryRower, wiID string) ([]RepoDecl, error) {
	var raw sql.NullString
	err := q.QueryRow(`SELECT repo_inventory FROM work_items WHERE id=?1`, wiID).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, Fail(api.ErrCoreNotFound, "", "work item %s", wiID)
	}
	if err != nil {
		return nil, err
	}
	return parseInventory(raw.String)
}

func parseInventory(raw string) ([]RepoDecl, error) {
	if raw == "" {
		return nil, nil
	}
	var inv []RepoDecl
	if err := json.Unmarshal([]byte(raw), &inv); err != nil {
		return nil, err
	}
	return inv, nil
}

// claimReposTx answers the claim's task repos: the declared ones, else every
// repo of the project. A declared name the project does not have refuses the
// claim and leaves the work item as it was.
func claimReposTx(tx *sql.Tx, wiID, projectID string) ([]api.ProjectRepo, error) {
	inv, err := repoInventoryOf(tx, wiID)
	if err != nil {
		return nil, err
	}
	projectRepos, err := projectReposTx(tx, projectID)
	if err != nil || len(inv) == 0 {
		return projectRepos, err
	}
	byName := map[string]api.ProjectRepo{}
	for _, pr := range projectRepos {
		byName[pr.Name] = pr
	}
	repos := make([]api.ProjectRepo, 0, len(inv))
	for _, r := range inv {
		pr, ok := byName[r.Name]
		if !ok {
			return nil, Fail(api.ErrCoreConflict, "INVENTORY_REPO_GONE",
				"declared repo %q is no longer one of the project's repos; restore it on the project, or cancel and re-file the work item", r.Name)
		}
		repos = append(repos, pr)
	}
	return repos, nil
}

// inventoryRepoGone reports whether the frozen inventory names a repo not in
// inProject. Every claim of such a work item would only be refused
// INVENTORY_REPO_GONE, so the ready queue leaves it out until the repo is back.
func inventoryRepoGone(raw string, inProject map[string]bool) (bool, error) {
	inv, err := parseInventory(raw)
	if err != nil {
		return false, err
	}
	for _, r := range inv {
		if !inProject[r.Name] {
			return true, nil
		}
	}
	return false, nil
}
