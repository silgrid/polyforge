package test

import (
	"bytes"
	"crypto/ed25519"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
	_ "modernc.org/sqlite"
)

// ---------------------------------------------------------------------------
// w11 helpers.

// w11Key derives a deterministic Ed25519 identity and its base64 public
// half (the wire spelling).
func w11Key(t *testing.T, seed byte) (string, ed25519.PrivateKey) {
	t.Helper()
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{seed}, ed25519.SeedSize))
	return base64.StdEncoding.EncodeToString(priv.Public().(ed25519.PublicKey)), priv
}

// w11ErrCode extracts a typed api error code ("" when err is nil,
// "ERR:<msg>" when it is not a typed error).
func w11ErrCode(err error) string {
	if err == nil {
		return ""
	}
	var ae *api.Error
	if errors.As(err, &ae) {
		return ae.Code
	}
	return "ERR:" + err.Error()
}

// w11Heartbeat posts one SIGNED heartbeat (the heartbeat is a
// machine-face request) and returns the decoded answer. priv is the key the
// body's public_key presents — or the row's bound key when the body presents
// none (the superseded refresh case).
func w11Heartbeat(t *testing.T, c *aihubclient.Client, body map[string]any, priv ed25519.PrivateKey) map[string]any {
	t.Helper()
	machine, _ := body["machine_id"].(string)
	if machine == "" || priv == nil {
		t.Fatalf("heartbeat %v needs a machine_id and a signing key", body)
	}
	c.SetMachineIdentity(machine, priv)
	var out map[string]any
	if err := c.SignedDo("POST", "/api/v1/machines/heartbeat", body, &out); err != nil {
		t.Fatalf("heartbeat %v: %v", machine, err)
	}
	return out
}

// w11MachineRows reads the machines liveness face as raw rows (the new
// role/launcher/public_key fields are not part of the frozen
// aihubclient.MachineStatus type).
func w11MachineRows(t *testing.T, c *aihubclient.Client) map[string]map[string]any {
	t.Helper()
	raw, err := c.ListMachinesRaw()
	if err != nil {
		t.Fatalf("list machines: %v", err)
	}
	var list struct {
		Machines []map[string]any `json:"machines"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		t.Fatalf("machines undecodable: %v (%s)", err, raw)
	}
	out := map[string]map[string]any{}
	for _, m := range list.Machines {
		if id, _ := m["id"].(string); id != "" {
			out[id] = m
		}
	}
	return out
}

// w11MintKey creates one human user plus an API key.
func w11MintKey(t *testing.T, inst *v1Install, name string) (string, string) {
	t.Helper()
	raw, err := inst.client.CreateUser(aihubclient.UserCreateRequest{
		DisplayName: name, Email: name + "@w11.invalid", UserType: "human", Role: "writer",
	})
	if err != nil {
		t.Fatalf("create user %s: %v", name, err)
	}
	var user struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &user); err != nil || user.ID == "" {
		t.Fatalf("user answer for %s: %v (%s)", name, err, raw)
	}
	raw, err = inst.client.CreateApiKey(aihubclient.ApiKeyCreateRequest{UserID: user.ID})
	if err != nil {
		t.Fatalf("mint key for %s: %v", name, err)
	}
	var key struct {
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &key); err != nil || key.Plain == "" {
		t.Fatalf("key answer for %s: %v (%s)", name, err, raw)
	}
	return user.ID, key.Plain
}

// w11PfAs runs the real pf CLI against the install as the given key and
// returns combined output plus exit code (never fatal on non-zero: the
// scenarios assert both the success and the refusal arm).
func w11PfAs(t *testing.T, inst *v1Install, apiKey string, args ...string) (string, int) {
	t.Helper()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t)}, args...)...)
	cmd.Env = append(os.Environ(), "PF_SERVER="+inst.url, "PF_API_KEY="+apiKey, "PF_USER_ID=usr_root")
	var out strings.Builder
	v1BusinessCmd(t, cmd)
	cmd.Stdout, cmd.Stderr = &out, &out
	err := cmd.Run()
	if err == nil {
		return out.String(), 0
	}
	ee, ok := err.(*exec.ExitError)
	if !ok {
		t.Fatalf("pf %v: %v", args, err)
	}
	return out.String(), ee.ExitCode()
}

// w11DB opens the running aihub's on-disk database read-only.
func w11DB(t *testing.T, inst *v1Install) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(inst.dataDir, "aihub.db")+"?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open aihub.db: %v", err)
	}
	return db
}

// w11Count counts rows in a table; a missing table counts as zero (the
// pre-code tree has no messaging tables).
func w11Count(t *testing.T, inst *v1Install, table string) int {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	var n int
	if err := db.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&n); err != nil {
		return 0
	}
	return n
}

// w11HasTableLike reports whether aihub persists a table whose name
// contains one of subs — the relay-only probe (a persisted progress or
// artifact snapshot/inbox would surface here).
func w11HasTableLike(t *testing.T, inst *v1Install, subs ...string) bool {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	rows, err := db.Query("SELECT name FROM sqlite_master WHERE type='table'")
	if err != nil {
		t.Fatalf("sqlite_master: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			t.Fatal(err)
		}
		lower := strings.ToLower(name)
		for _, s := range subs {
			if strings.Contains(lower, s) {
				return true
			}
		}
	}
	return false
}

// ---------------------------------------------------------------------------
// W11-S1: identity binding, launcher/operator and supersession.

func TestMachineRegistrationBindsIdentityAndSupersedes(t *testing.T) {
	inst := newV1Install(t)
	pkA, privA := w11Key(t, 0x11)
	pkB, privB := w11Key(t, 0x22)

	reg := w11Heartbeat(t, inst.client, map[string]any{
		"machine_id": "w11-a", "public_key": pkA, "launcher": "pi-web",
		"role": "interactive", "live_wi_ids": []string{},
	}, privA)
	if reg["machine_face_version"] == nil {
		t.Fatalf("first registration did not advertise the machine face: %v", reg)
	}
	if reg["role"] != "interactive" {
		t.Fatalf("first registration role = %v, want interactive: %v", reg["role"], reg)
	}

	refused := w11Heartbeat(t, inst.client, map[string]any{
		"machine_id": "w11-b", "public_key": pkB, "launcher": "claude",
		"role": "interactive", "live_wi_ids": []string{},
	}, privB)
	if s, _ := refused["interactive_refused"].(string); !strings.Contains(s, "w11-a") {
		t.Fatalf("second interactive not refused naming the holder: %v", refused)
	}
	if refused["role"] != "runner" {
		t.Fatalf("refused daemon role = %v, want runner: %v", refused["role"], refused)
	}

	forced := w11Heartbeat(t, inst.client, map[string]any{
		"machine_id": "w11-b", "public_key": pkB, "launcher": "claude",
		"role": "interactive", "force": true, "live_wi_ids": []string{},
	}, privB)
	if forced["role"] != "interactive" {
		t.Fatalf("forced registration role = %v, want interactive: %v", forced["role"], forced)
	}

	superseded := w11Heartbeat(t, inst.client, map[string]any{
		"machine_id": "w11-a", "live_wi_ids": []string{},
	}, privA)
	if superseded["superseded"] != true || superseded["superseded_by"] != "w11-b" {
		t.Fatalf("superseded daemon not told: %v", superseded)
	}
	if superseded["role"] != "runner" {
		t.Fatalf("superseded daemon role = %v, want runner: %v", superseded["role"], superseded)
	}

	rows := w11MachineRows(t, inst.client)
	if rows["w11-a"]["role"] != "runner" || rows["w11-b"]["role"] != "interactive" {
		t.Fatalf("machines list role projection wrong: %v", rows)
	}
	if rows["w11-a"]["launcher"] != "pi-web" || rows["w11-b"]["launcher"] != "claude" {
		t.Fatalf("machines list launcher projection wrong: %v", rows)
	}
	if rows["w11-a"]["public_key"] != pkA {
		t.Fatalf("machines list lost the bound public key: %v", rows["w11-a"])
	}
	if rows["w11-a"]["operator_id"] == "" {
		t.Fatalf("machines list lost the operator binding: %v", rows["w11-a"])
	}
}

// ---------------------------------------------------------------------------
// W11-S4: remote progress query through the real relay.

func TestRemoteProgressQueryRelaysSnapshot(t *testing.T) {
	inst := newV1Install(t)
	wi := inst.newWI(t, "w11 remote progress", []map[string]any{
		{"do": "envelope", "id": "fix", "park": true},
	}, nil)

	prepareSessionPlan(t, inst, wi)
	t.Cleanup(func() { killOrphans(wi) })
	holder := newSessionDaemon(t, inst, optAuto(), optMachineID("w11-holder"))
	holder.start()
	waitUntil(t, 120*time.Second, "WI held running/blocked by the holder", func() bool {
		st := inst.wiStatus(t, wi)
		return st == "running" || st == "parked"
	})
	waitUntil(t, 60*time.Second, "holder capsule snapshot known", func() bool {
		return watchSoft(holder, wi) != nil
	})
	// The GIVEN is the parked fix step. Hub running/blocked plus a Known
	// snapshot are already true in the holder's claim window, so sampling
	// there compares two different moments of a progressing WI (claiming /
	// no step now vs running / fix a few ms later). Park is a silent live
	// wedge: wait for the fake agent's park record and for the event
	// sequence to stop moving, then both samples see the same stable step.
	dir := lifecycleDir(holder, wi)
	waitUntil(t, 90*time.Second, "holder running fix", func() bool {
		run := lifecycleState(t, dir)
		return run.Status == "active" && run.Step == "fix" && run.Awaiting == "session" && run.Session != ""
	})
	waitUntil(t, 30*time.Second, "the fake agent never parked at fix", func() bool {
		for _, rec := range fakeJournal(t, dir) {
			if rec["type"] == "park" && rec["step"] == "fix" {
				return true
			}
		}
		return false
	})
	quietSeq, quietSince := int64(-1), time.Time{}
	waitUntil(t, 60*time.Second, "holder snapshot never went quiet", func() bool {
		snap := watchSoft(holder, wi)
		if snap == nil {
			return false
		}
		if quietSeq != snap.LastSeq {
			quietSeq, quietSince = snap.LastSeq, time.Now()
			return false
		}
		return time.Since(quietSince) >= 1500*time.Millisecond
	})

	caller := newSessionDaemon(t, inst, optMachineID("w11-caller"))
	caller.start()

	out := caller.pf(t, "watch", wi, "--once", "--json")
	var remote map[string]any
	if err := json.Unmarshal([]byte(out), &remote); err != nil {
		t.Fatalf("remote --json snapshot undecodable: %v (%s)", err, out)
	}
	if remote["holder_machine"] != "w11-holder" {
		t.Fatalf("holder_machine = %v, want w11-holder (%s)", remote["holder_machine"], out)
	}

	localOut := holder.pf(t, "watch", wi, "--once", "--json")
	var local map[string]any
	if err := json.Unmarshal([]byte(localOut), &local); err != nil {
		t.Fatalf("local --json snapshot undecodable: %v (%s)", err, localOut)
	}
	delete(remote, "holder_machine")
	// The witness is the shape plus the identity/state fields, not value
	// equality over time-relative presentation fields (oracle (i)): two
	// live samples taken at different instants cannot be value-equal.
	if err := w11ShapeMatches("snapshot", remote, local); err != nil {
		t.Fatalf("remote snapshot shape differs from local: %v\n remote=%v\n local=%v", err, remote, local)
	}
	for _, field := range []string{"work_item", "slug", "known", "hub_status", "last_seq"} {
		if remote[field] != local[field] {
			t.Fatalf("remote %s = %v, local %v", field, remote[field], local[field])
		}
	}
	if got, want := w11Nested(remote, "execution", "current_step"), w11Nested(local, "execution", "current_step"); got != want || got != "fix" {
		t.Fatalf("remote step = %v, local %v", got, want)
	}
	if got, want := w11Nested(remote, "job", "status"), w11Nested(local, "job", "status"); got != want || got != "active" {
		t.Fatalf("remote job status = %v, local %v", got, want)
	}
	if job, ok := w11Nested(remote, "job").(map[string]any); ok {
		if v, present := job["last_progress_ago_sec"]; present {
			if _, ok := v.(float64); !ok {
				t.Fatalf("last_progress_ago_sec is not a number: %T", v)
			}
		}
	}

	if w11HasTableLike(t, inst, "progress", "snapshot", "pending", "inbox", "relay") {
		t.Fatalf("aihub persisted a relay table; query responses must stay in memory")
	}
}

// w11Nested walks a decoded JSON object by keys; nil when a step is not a
// map or the key is absent.
func w11Nested(m map[string]any, keys ...string) any {
	var cur any = m
	for _, k := range keys {
		mm, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mm[k]
	}
	return cur
}

// w11ShapeMatches compares the JSON key-set shape of two decoded
// snapshots at every level. Scalar values are not compared (event
// seq/timestamps are time-relative), and last_progress_ago_sec is
// excluded because its presence depends on when the sample ran; the test
// still checks its type when present.
func w11ShapeMatches(path string, remote, local any) error {
	switch rv := remote.(type) {
	case map[string]any:
		lv, ok := local.(map[string]any)
		if !ok {
			return fmt.Errorf("%s: remote is %T, local is %T", path, remote, local)
		}
		for k, v := range rv {
			if k == "last_progress_ago_sec" {
				continue
			}
			lvv, ok := lv[k]
			if !ok {
				return fmt.Errorf("%s: local lacks key %q", path, k)
			}
			if err := w11ShapeMatches(path+"."+k, v, lvv); err != nil {
				return err
			}
		}
		for k := range lv {
			if k == "last_progress_ago_sec" {
				continue
			}
			if _, ok := rv[k]; !ok {
				return fmt.Errorf("%s: remote lacks key %q", path, k)
			}
		}
		return nil
	case []any:
		lv, ok := local.([]any)
		if !ok {
			return fmt.Errorf("%s: remote is %T, local is %T", path, remote, local)
		}
		n := len(rv)
		if len(lv) < n {
			n = len(lv)
		}
		for i := 0; i < n; i++ {
			if err := w11ShapeMatches(fmt.Sprintf("%s[%d]", path, i), rv[i], lv[i]); err != nil {
				return err
			}
		}
		return nil
	default:
		return nil
	}
}

func TestMessagingGuardsAndCLI(t *testing.T) {
	inst := newV1Install(t)
	_, key := w11MintKey(t, inst, "w11-g1")
	uid2, _ := w11MintKey(t, inst, "w11-g2")
	c := aihubclient.New(inst.url, key)
	// A message goes to one user as text: any other address or payload is refused.
	for _, body := range []map[string]any{
		{"chat_id": "chat_1", "text": "hi"},
		{"wi": "wi_1", "text": "hi"},
		{"broadcast": true, "text": "hi"},
		{"machine": "w11-a", "text": "hi"},
		{"to": "*", "text": "hi"},
		{"to": uid2, "text": "hi", "file": "transcript"},
	} {
		if err := c.Do("POST", "/api/v1/messages", body, nil); w11ErrCode(err) == "" {
			t.Fatalf("mis-addressed send accepted: %v", body)
		}
	}
	if out, code := w11PfAs(t, inst, key, "--json", "msg", "send", "--to", uid2, "--text", "w11 via cli"); code != 0 {
		t.Fatalf("pf msg send exit %d: %s", code, out)
	}
	if out, code := w11PfAs(t, inst, key, "--json", "msg", "list"); code != 0 || !strings.Contains(out, uid2) {
		t.Fatalf("pf msg list exit %d: %s", code, out)
	}
	if n := w11Count(t, inst, "messages"); n != 1 {
		t.Fatalf("%d messages stored, want the one pf sent", n)
	}
}
