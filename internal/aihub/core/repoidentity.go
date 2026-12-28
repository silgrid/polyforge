package core

import (
	"net/url"
	"strings"

	"github.com/silgrid/polyforge/internal/common/api"
)

type RepoIdentity struct {
	Host  string
	Owner string
	Name  string
}

func (r RepoIdentity) Key() string {
	return r.Host + "/" + r.Owner + "/" + r.Name
}

func NormalizeRepoURL(raw string) (RepoIdentity, error) {
	host, path, err := parseRepoURL(raw)
	if err != nil {
		return RepoIdentity{}, err
	}
	host = strings.ToLower(strings.TrimSpace(host))
	path = strings.Trim(strings.TrimSpace(path), "/")
	path = strings.Trim(strings.TrimSuffix(path, ".git"), "/")
	if host == "" || strings.ContainsAny(host, " /\\") {
		return RepoIdentity{}, Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
			"repository %q carries no forge host", raw)
	}
	segs := strings.Split(path, "/")
	if len(segs) < 2 {
		return RepoIdentity{}, Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
			"repository %q carries no owner/name path", raw)
	}
	for _, s := range segs {
		if s == "" || s == "." || s == ".." {
			return RepoIdentity{}, Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
				"repository %q carries an empty or relative path segment", raw)
		}
	}
	return RepoIdentity{
		Host:  host,
		Owner: strings.ToLower(strings.Join(segs[:len(segs)-1], "/")),
		Name:  strings.ToLower(segs[len(segs)-1]),
	}, nil
}

type RepoIdentities struct {
	db *DB
}

func NewRepoIdentities(db *DB) *RepoIdentities {
	return &RepoIdentities{db: db}
}

func (r *RepoIdentities) Key(rawURL string) (string, error) {
	id, err := NormalizeRepoURL(rawURL)
	if err != nil {
		return "", err
	}
	key := id.Key()
	rows, err := r.db.Query(`SELECT DISTINCT repo_key FROM repo_aliases WHERE alias=?1 ORDER BY repo_key`, key)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return "", err
		}
		keys = append(keys, k)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	switch len(keys) {
	case 0:
		return key, nil
	case 1:
		return keys[0], nil
	default:
		return "", Fail(api.ErrAuthForbidden, "LEASE_REPO_AMBIGUOUS",
			"repository %q is aliased to %d keys (%s); the landing lock pauses until an operator keeps one",
			key, len(keys), strings.Join(keys, ", "))
	}
}

func parseRepoURL(raw string) (host, path string, err error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return "", "", Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID", "empty repository URL")
	}
	if strings.Contains(s, "://") {
		u, err := url.Parse(s)
		if err == nil && strings.EqualFold(u.Scheme, "file") {
			if h := u.Hostname(); h != "" && !strings.EqualFold(h, "localhost") {
				return "", "", Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
					"repository %q is a file URL naming host %q", raw, h)
			}
			return "file", u.Path, nil
		}
		if err != nil || u.Hostname() == "" {
			return "", "", Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
				"repository %q is not a URL with a host", raw)
		}
		switch strings.ToLower(u.Scheme) {
		case "ssh", "git", "http", "https":
		default:
			return "", "", Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
				"repository %q uses unsupported scheme %q", raw, u.Scheme)
		}
		return u.Hostname(), u.Path, nil
	}
	if i := strings.IndexByte(s, ':'); i > 0 && !strings.ContainsAny(s[:i], "/\\") {
		hostPart := s[:i]
		if j := strings.LastIndexByte(hostPart, '@'); j >= 0 {
			hostPart = hostPart[j+1:]
		}
		return hostPart, s[i+1:], nil
	}
	return "", "", Fail(api.ErrCoreBadInput, "LEASE_REPO_INVALID",
		"repository %q is neither a URL nor an SCP-style remote", raw)
}
