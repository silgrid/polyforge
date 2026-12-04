//go:build e5xval

// The Go side of the station Cell face's cross-implementation test
// (polyforge#286 dev.29 E5, gate G4). It is not a package of its own:
// packages/pf-station's test/cells/xval.test.ts overlays it into
// internal/polyforge/daemon as zz_e5xval_test.go and runs
//
//	GOWORK=off go test -tags e5xval -overlay <ov.json> ./internal/polyforge/daemon -run '^TestE5Xval$' -count=1
//
// with E5XVAL_REQ naming a request file and E5XVAL_OUT the answer file, so
// every byte and text below comes from the daemon's own unexported writers,
// readers and refusals:
//
//   - the state-dir files: writeIdentity, writeEffective, ResolveDaemonID
//     write under <dir>/go/…; readIdentity, readEffective, readChosenRole,
//     parseMachineKey (loadOrCreateMachineKey) read what the TS port wrote
//     under <dir>/ts/…;
//   - identityMismatch's text;
//   - exclusiveCreate's forwarded body (a lane set on disk);
//   - verifyCandidateKey's refusals against a key-to-user hub (one test
//     daemon, as drain_test.go's TestVerifyCandidateKeyChangesNothing).
//
// The build tag keeps it out of every ordinary build; it is deleted with the
// Go daemon it exercises.
package daemon

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
)

type e5Req struct {
	Dir        string          `json:"dir"`
	Identities []cellIdentity  `json:"identities"`
	Effectives []effectiveConn `json:"effectives"`
	DaemonIDs  []struct {
		Stored    *string `json:"stored"`
		Requested string  `json:"requested"`
		Explicit  bool    `json:"explicit"`
	} `json:"daemon_ids"`
	MachineKeys []string  `json:"machine_keys"`
	ChosenRoles []*string `json:"chosen_roles"`
	Mismatches  []struct {
		Profile  string `json:"profile"`
		Recorded string `json:"recorded"`
		Server   string `json:"server"`
	} `json:"mismatches"`
	Exclusive struct {
		WorkflowsDir string `json:"workflows_dir"`
		Cases        []struct {
			Method string `json:"method"`
			Path   string `json:"path"`
			Body   string `json:"body"`
		} `json:"cases"`
	} `json:"exclusive"`
	VerifyKeys []string `json:"verify_keys"`
}

// effectiveConn mirrors effectiveConnection with exported JSON for the request.
type effectiveConn struct {
	APIKey        string `json:"api_key"`
	PendingAPIKey string `json:"pending_api_key"`
}

type e5Out struct {
	IdentityReads  []*cellIdentity  `json:"identity_reads"`
	EffectiveReads []*effectiveConn `json:"effective_reads"`
	DaemonIDs      []struct {
		ID  string `json:"id"`
		Err string `json:"err"`
	} `json:"daemon_ids"`
	MachineKeys []struct {
		Pub string `json:"pub"`
		Err string `json:"err"`
	} `json:"machine_keys"`
	ChosenRoles []string `json:"chosen_roles"`
	Mismatches  []string `json:"mismatches"`
	Exclusive   []string `json:"exclusive"`
	Verify      []struct {
		User   string `json:"user"`
		Code   string `json:"code"`
		Detail string `json:"detail"`
	} `json:"verify"`
}

func TestE5Xval(t *testing.T) {
	raw, err := os.ReadFile(os.Getenv("E5XVAL_REQ"))
	if err != nil {
		t.Fatal(err)
	}
	var req e5Req
	if err := json.Unmarshal(raw, &req); err != nil {
		t.Fatal(err)
	}
	var out e5Out
	sub := func(side, kind string, i int) string {
		return filepath.Join(req.Dir, side, kind+"-"+strconv.Itoa(i))
	}
	for i, id := range req.Identities {
		if err := writeIdentity(sub("go", "identity", i), id); err != nil {
			t.Fatal(err)
		}
		var got *cellIdentity
		if r, ok := readIdentity(sub("ts", "identity", i)); ok {
			got = &r
		}
		out.IdentityReads = append(out.IdentityReads, got)
	}
	for i, e := range req.Effectives {
		if err := writeEffective(sub("go", "effective", i), effectiveConnection{APIKey: e.APIKey, PendingAPIKey: e.PendingAPIKey}); err != nil {
			t.Fatal(err)
		}
		var got *effectiveConn
		if r, ok := readEffective(sub("ts", "effective", i)); ok {
			got = &effectiveConn{APIKey: r.APIKey, PendingAPIKey: r.PendingAPIKey}
		}
		out.EffectiveReads = append(out.EffectiveReads, got)
	}
	for i, c := range req.DaemonIDs {
		dir := sub("go", "daemonid", i)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if c.Stored != nil {
			if err := os.WriteFile(filepath.Join(dir, daemonIDFile), []byte(*c.Stored), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		id, err := ResolveDaemonID(dir, c.Requested, c.Explicit)
		row := struct {
			ID  string `json:"id"`
			Err string `json:"err"`
		}{ID: id}
		if err != nil {
			row.Err = strings.ReplaceAll(err.Error(), dir, "<dir>")
		}
		out.DaemonIDs = append(out.DaemonIDs, row)
	}
	for i, content := range req.MachineKeys {
		dir := sub("go", "machinekey", i)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, machineKeyFile), []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		_, pub, err := loadOrCreateMachineKey(dir)
		row := struct {
			Pub string `json:"pub"`
			Err string `json:"err"`
		}{Pub: pub}
		if err != nil {
			row.Err = strings.ReplaceAll(err.Error(), dir, "<dir>")
		}
		out.MachineKeys = append(out.MachineKeys, row)
	}
	for i, content := range req.ChosenRoles {
		dir := sub("go", "role", i)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if content != nil {
			if err := os.WriteFile(filepath.Join(dir, chosenRoleFile), []byte(*content), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		out.ChosenRoles = append(out.ChosenRoles, readChosenRole(dir))
	}
	for i, m := range req.Mismatches {
		dir := sub("go", "mismatch", i)
		if m.Recorded != "" {
			if err := writeIdentity(dir, cellIdentity{Server: m.Recorded}); err != nil {
				t.Fatal(err)
			}
		}
		out.Mismatches = append(out.Mismatches, strings.ReplaceAll(identityMismatch(m.Profile, dir, m.Server), dir, "<dir>"))
	}
	if len(req.Exclusive.Cases) > 0 {
		d := &Daemon{cfg: Config{WorkflowsDir: req.Exclusive.WorkflowsDir}}
		for _, c := range req.Exclusive.Cases {
			out.Exclusive = append(out.Exclusive, string(d.exclusiveCreate(c.Method, c.Path, []byte(c.Body))))
		}
	}
	if len(req.VerifyKeys) > 0 {
		users := map[string]string{"k-old": "usr_1", "k-new": "usr_1", "k-other": "usr_2"}
		hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			user, ok := users[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
			if !ok || r.URL.Path != "/api/v1/machines/heartbeat" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"code":"AUTH-401","detail":"invalid api key"}`))
				return
			}
			_ = json.NewEncoder(w).Encode(api.MachineHeartbeatResult{MachineID: "m-test", OperatorID: user})
		}))
		t.Cleanup(hub.Close)
		td := newTestDaemon(t, func(c *Config) { c.Server, c.APIKey = hub.URL, "k-old" })
		<-td.ready
		if err := writeIdentity(td.cfg.DataDir, cellIdentity{Server: hub.URL, User: "usr_1"}); err != nil {
			t.Fatal(err)
		}
		for _, key := range req.VerifyKeys {
			user, err := td.verifyCandidateKey(key)
			row := struct {
				User   string `json:"user"`
				Code   string `json:"code"`
				Detail string `json:"detail"`
			}{User: user}
			if ae, ok := err.(*api.Error); ok {
				row.Code, row.Detail = ae.Code, ae.Detail
			} else if err != nil {
				row.Detail = err.Error()
			}
			out.Verify = append(out.Verify, row)
		}
	}
	blob, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv("E5XVAL_OUT"), blob, 0o644); err != nil {
		t.Fatal(err)
	}
}
