package server

import (
	"crypto/ed25519"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

const devReleaseFixturePath = "/dev-release-fixture"

func devReleaseFixtureRequest(token, machine string, priv ed25519.PrivateKey) *http.Request {
	r := httptest.NewRequest(http.MethodGet, devReleaseFixturePath, nil)
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	if priv != nil {
		ts, nonce := time.Now().Unix(), machinesign.NewNonce()
		r.Header.Set(machinesign.HeaderMachineID, machine)
		r.Header.Set(machinesign.HeaderTimestamp, strconv.FormatInt(ts, 10))
		r.Header.Set(machinesign.HeaderNonce, nonce)
		r.Header.Set(machinesign.HeaderSignature, machinesign.Sign(priv, r.Method, r.URL.Path, nil, ts, machine, nonce))
	}
	return r
}

func devReleaseWant(t *testing.T, s *Server, policy devReleasePolicy, r *http.Request, wantCode, wantDetail string) {
	t.Helper()
	err := s.authorizeDevRelease(r, policy)
	if wantCode == "" {
		if err != nil {
			t.Fatalf("eligible caller denied: %v", err)
		}
		return
	}
	var ae *api.Error
	if !errors.As(err, &ae) || ae.Code != wantCode || ae.Detail != wantDetail || len(ae.Extra) != 0 {
		t.Fatalf("want %s with generic detail, got %v", wantCode, err)
	}
}

func TestDevReleaseAuthorization(t *testing.T) {
	dir := t.TempDir()
	db, err := core.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s := New(db, dir, nil)

	newUser := func(name, role, kind string) string {
		u, err := s.Admin.CreateUser(name, name+"@example.test", role, kind)
		if err != nil {
			t.Fatal(err)
		}
		return u.ID
	}
	newProject := func(name, creator string) string {
		p, err := s.Admin.CreateProject(core.CreateProjectRequest{Name: name}, creator)
		if err != nil {
			t.Fatal(err)
		}
		return p.ID
	}
	newKey := func(user, scope string) *core.IssuedKey {
		k, err := s.Admin.CreateAPIKey(user, "fixture", scope)
		if err != nil {
			t.Fatal(err)
		}
		return k
	}
	addMember := func(project, user, role string) {
		if err := s.Admin.AddMember(project, user, role); err != nil {
			t.Fatal(err)
		}
	}
	register := func(user, machine string) ed25519.PrivateKey {
		pub, priv := machineKey(t)
		_, err := s.Admin.HeartbeatAuthorized(core.MachineHeartbeat{MachineID: machine, PublicKey: pub, Role: "runner"},
			core.HeartbeatProof{CallerID: user, Signed: true, KeyB64: pub}, nil)
		if err != nil {
			t.Fatal(err)
		}
		return priv
	}

	maintainer := newUser("maintainer", "writer", "human")
	project := newProject("release-fixture", maintainer)
	nonMember := newUser("non-member", "writer", "human")
	other := newProject("other-fixture", nonMember)
	member := newUser("member", "writer", "human")
	addMember(project, member, "viewer")
	globalAdmin := newUser("global-admin", "admin", "human")
	machineUser := newUser("machine-user", "writer", "machine")
	addMember(project, machineUser, "writer")

	memberKey := newKey(member, "")
	scopedKey := newKey(member, project)
	wrongScopeKey := newKey(member, other)
	nonMemberKey := newKey(nonMember, "")
	adminKey := newKey(globalAdmin, "")
	machineUserKey := newKey(machineUser, "")
	const memberDevice, otherDevice, adminDevice = "member-device", "other-device", "admin-device"
	memberPriv := register(member, memberDevice)
	otherPriv := register(nonMember, otherDevice)
	adminPriv := register(globalAdmin, adminDevice)
	policy := devReleasePolicy{enabled: true, projectID: project}

	allow := func(t *testing.T, token string) {
		devReleaseWant(t, s, policy, devReleaseFixtureRequest(token, memberDevice, memberPriv), "", "")
	}
	deny := func(t *testing.T, policy devReleasePolicy, r *http.Request) {
		devReleaseWant(t, s, policy, r, api.ErrAuthForbidden, "dev release access denied")
	}
	unauthenticated := func(t *testing.T, r *http.Request) {
		devReleaseWant(t, s, policy, r, api.ErrAuthUnauthorized, "invalid api key")
	}

	t.Run("member", func(t *testing.T) { allow(t, memberKey.Plain) })
	t.Run("same project scope", func(t *testing.T) { allow(t, scopedKey.Plain) })
	t.Run("other project scope", func(t *testing.T) {
		deny(t, policy, devReleaseFixtureRequest(wrongScopeKey.Plain, memberDevice, memberPriv))
	})
	t.Run("other project member", func(t *testing.T) {
		r := devReleaseFixtureRequest(nonMemberKey.Plain, otherDevice, otherPriv)
		r.URL.RawQuery = "project=" + other
		deny(t, policy, r)
	})
	t.Run("admin without membership", func(t *testing.T) {
		deny(t, policy, devReleaseFixtureRequest(adminKey.Plain, adminDevice, adminPriv))
	})
	t.Run("default closed", func(t *testing.T) {
		deny(t, devReleasePolicy{}, devReleaseFixtureRequest(memberKey.Plain, memberDevice, memberPriv))
		deny(t, devReleasePolicy{projectID: project}, devReleaseFixtureRequest(memberKey.Plain, memberDevice, memberPriv))
	})
	t.Run("missing or unknown project ID", func(t *testing.T) {
		for _, target := range []string{"", "prj_missing", "release-fixture"} {
			deny(t, devReleasePolicy{enabled: true, projectID: target}, devReleaseFixtureRequest(memberKey.Plain, memberDevice, memberPriv))
		}
	})
	t.Run("anonymous and step token", func(t *testing.T) {
		unauthenticated(t, devReleaseFixtureRequest("", "", nil))
		unauthenticated(t, devReleaseFixtureRequest("fixture-station-step-token", "", nil))
	})
	t.Run("no alternate auth scheme", func(t *testing.T) {
		r := devReleaseFixtureRequest("", memberDevice, memberPriv)
		r.Header.Set("Authorization", memberKey.Plain)
		unauthenticated(t, r)
	})
	t.Run("not a human operator", func(t *testing.T) {
		const device = "service-device"
		priv := register(machineUser, device)
		deny(t, policy, devReleaseFixtureRequest(machineUserKey.Plain, device, priv))
	})
	t.Run("no signed device context", func(t *testing.T) {
		r := devReleaseFixtureRequest(memberKey.Plain, "", nil)
		r.Header.Set(machinesign.HeaderMachineID, memberDevice)
		deny(t, policy, r)
	})
	t.Run("device not operated by caller", func(t *testing.T) {
		deny(t, policy, devReleaseFixtureRequest(memberKey.Plain, otherDevice, otherPriv))
	})
	t.Run("project disabled", func(t *testing.T) {
		allow(t, memberKey.Plain)
		if _, err := s.Admin.DeactivateProject(project); err != nil {
			t.Fatal(err)
		}
		deny(t, policy, devReleaseFixtureRequest(memberKey.Plain, memberDevice, memberPriv))
		if _, err := s.Admin.RestoreProject(project); err != nil {
			t.Fatal(err)
		}
		allow(t, memberKey.Plain)
	})
	t.Run("key revoked", func(t *testing.T) {
		allow(t, scopedKey.Plain)
		if err := s.Admin.RevokeAPIKey(scopedKey.Token.ID); err != nil {
			t.Fatal(err)
		}
		unauthenticated(t, devReleaseFixtureRequest(scopedKey.Plain, memberDevice, memberPriv))
	})
	t.Run("membership revoked", func(t *testing.T) {
		allow(t, memberKey.Plain)
		remove := []string{member}
		if _, err := s.Admin.PatchProject(project, core.ProjectPatchRequest{RemoveMembers: &remove}); err != nil {
			t.Fatal(err)
		}
		deny(t, policy, devReleaseFixtureRequest(memberKey.Plain, memberDevice, memberPriv))
	})
	t.Run("backing store failure", func(t *testing.T) {
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
		devReleaseWant(t, s, policy, devReleaseFixtureRequest(memberKey.Plain, memberDevice, memberPriv), api.ErrCoreInternal, "dev release authorization unavailable")
	})
}

func TestDevReleaseNotMounted(t *testing.T) {
	s := New(nil, t.TempDir(), nil)
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		for _, path := range []string{"eligibility", "manifest/fixture", "artifact/fixture"} {
			w := httptest.NewRecorder()
			s.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/release/dev/"+path, nil))
			if w.Code != http.StatusNotFound || w.Header().Get("Location") != "" {
				t.Fatalf("%s %s: want unmounted 404, got %d", method, path, w.Code)
			}
		}
	}
}
