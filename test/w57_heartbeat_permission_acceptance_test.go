package test

// w57_heartbeat_permission_acceptance_test.go: the e2e acceptance suite for
// (the machine-heartbeat permission model), authored BEFORE
// `code` against artifacts/spec.md only.
//
// Every case drives the shipped `aihub` binary as a real process over real
// HTTP with a real Ed25519 signing client (the machine face's own
// X-PF-* scheme, ed25519 hex over
// METHOD\nPATH\nsha256hex(body)\nTIMESTAMP\nMACHINE_ID) — no core-level
// shortcut and no symbol the pre-implementation tree lacks: responses and
// machines rows are read as raw JSON / generic sqlite columns, so the
// baseline reds are assertion-level, never build-level.
//
// Scenario document: artifacts/e2e-scenarios.md (W57-S1..W57-S12). Its
// labelled guard (the operator's unsigned beat accepted) went with the
// unsigned transition: W57-S5 pins the refusal.

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
	_ "modernc.org/sqlite"
)

// w57Path is the one route this suite drives.
const w57Path = "/api/v1/machines/heartbeat"

// ---------------------------------------------------------------------------
// Signing client helpers.

// w57Key derives a deterministic Ed25519 identity plus its base64 wire
// spelling (the machine face's public_key encoding).
func w57Key(t *testing.T, seed byte) (string, ed25519.PrivateKey) {
	t.Helper()
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{seed}, ed25519.SeedSize))
	return base64.StdEncoding.EncodeToString(priv.Public().(ed25519.PublicKey)), priv
}

// w57Sign is the machine face's canonical signature (the spec reuses
// internal/common/machinesign; this file re-derives it rather than importing
// the package, so the suite tests the wire, not an internal symbol).
func w57Sign(method, path string, body []byte, ts int64, machine string, key ed25519.PrivateKey) string {
	sum := sha256.Sum256(body)
	canon := method + "\n" + path + "\n" + hex.EncodeToString(sum[:]) + "\n" +
		strconv.FormatInt(ts, 10) + "\n" + machine
	return hex.EncodeToString(ed25519.Sign(key, []byte(canon)))
}

// w57Ans is one heartbeat answer as the wire delivered it: status, the
// typed error code/detail when the body carried one, and the decoded JSON.
type w57Ans struct {
	Status int
	Code   string
	Detail string
	Body   map[string]any
	Raw    string
}

func (a w57Ans) String() string {
	return fmt.Sprintf("status=%d code=%q detail=%q body=%s", a.Status, a.Code, a.Detail, a.Raw)
}

// w57JSON marshals a body once: the bytes signed are the bytes sent.
func w57JSON(t *testing.T, v map[string]any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal heartbeat body: %v", err)
	}
	return b
}

// w57Beat posts one heartbeat over real HTTP. priv != nil signs with the
// machine-face headers; ts == 0 means "now". The refusal arms assert the
// typed answer, never a transport error.
func w57Beat(t *testing.T, inst *v1Install, bearer string, body []byte, machine string, priv ed25519.PrivateKey, ts int64) w57Ans {
	t.Helper()
	req, err := http.NewRequest("POST", inst.url+w57Path, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("build heartbeat request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Content-Type", "application/json")
	if priv != nil {
		if ts == 0 {
			ts = time.Now().Unix()
		}
		req.Header.Set("X-PF-Machine-ID", machine)
		req.Header.Set("X-PF-Timestamp", strconv.FormatInt(ts, 10))
		req.Header.Set("X-PF-Signature", w57Sign("POST", w57Path, body, ts, machine, priv))
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("heartbeat %s: %v", machine, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	ans := w57Ans{Status: resp.StatusCode, Raw: string(raw)}
	var typed api.Error
	if json.Unmarshal(raw, &typed) == nil {
		ans.Code, ans.Detail = typed.Code, typed.Detail
	}
	_ = json.Unmarshal(raw, &ans.Body)
	return ans
}

// w57Register posts a first registration signed by priv and presenting pub.
// Cases whose subject is NOT the registration gate use a maintainer operator
// (one of the two identities the base tree admits) so their own assertion —
// not the gate — is the baseline red.
func w57Register(t *testing.T, inst *v1Install, bearer, machine string, priv ed25519.PrivateKey, pub string) w57Ans {
	t.Helper()
	body := w57JSON(t, map[string]any{
		"machine_id": machine, "public_key": pub, "launcher": "pi-web",
		"role": "runner", "live_wi_ids": []string{},
	})
	return w57Beat(t, inst, bearer, body, machine, priv, 0)
}

// w57User mints one human user and an API key, optionally granting a
// project_members row with memberRole ("" = no membership row at all).
// A global admin is role "admin" with memberRole "".
func w57User(t *testing.T, inst *v1Install, name, role, memberRole string) (userID, keyID, plain string) {
	t.Helper()
	raw, err := inst.client.CreateUser(aihubclient.UserCreateRequest{
		DisplayName: name, Email: name + "@w57.invalid", UserType: "human", Role: role,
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
		Token struct {
			ID string `json:"id"`
		} `json:"token"`
		Plain string `json:"plain"`
	}
	if err := json.Unmarshal(raw, &key); err != nil || key.Plain == "" || key.Token.ID == "" {
		t.Fatalf("key answer for %s: %v (%s)", name, err, raw)
	}
	if memberRole != "" {
		members := []aihubclient.ProjectMember{{UserID: user.ID, Role: memberRole}}
		if _, err := inst.client.PatchProject(v1Project, aihubclient.ProjectPatchRequest{Members: &members}); err != nil {
			t.Fatalf("grant %s the %s membership: %v", name, memberRole, err)
		}
	}
	return user.ID, key.Token.ID, key.Plain
}

// ---------------------------------------------------------------------------
// State readers (the running aihub's on-disk db, and the GET /machines face).

func w57DB(t *testing.T, inst *v1Install) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+inst.dataDir+"/aihub.db?_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatalf("open aihub.db: %v", err)
	}
	return db
}

// w57Row answers one machines row as a generic column map (nil = absent):
// the suite reads user_id/operator_id by name, so it works on both schemas.
func w57Row(t *testing.T, inst *v1Install, id string) map[string]any {
	t.Helper()
	db := w57DB(t, inst)
	defer db.Close()
	rows, err := db.Query(`SELECT * FROM machines WHERE id=?1`, id)
	if err != nil {
		t.Fatalf("read machines row %q: %v", id, err)
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil {
		t.Fatalf("machines columns: %v", err)
	}
	if !rows.Next() {
		return nil
	}
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	if err := rows.Scan(ptrs...); err != nil {
		t.Fatalf("scan machines row %q: %v", id, err)
	}
	out := map[string]any{}
	for i, c := range cols {
		if b, ok := vals[i].([]byte); ok {
			out[c] = string(b)
		} else {
			out[c] = vals[i]
		}
	}
	return out
}

// w57CheckRow asserts the named fields of one machines row. It answers the
// row so a caller can keep asserting on it.
func w57CheckRow(t *testing.T, inst *v1Install, id string, want map[string]any) map[string]any {
	t.Helper()
	row := w57Row(t, inst, id)
	if row == nil {
		t.Fatalf("machines row %q is absent", id)
	}
	for k, v := range want {
		if row[k] != v {
			t.Fatalf("machines row %q field %s = %#v, want %#v (row: %v)", id, k, row[k], v, row)
		}
	}
	return row
}

// ---------------------------------------------------------------------------
// W57-S10 (spec R3): admin /rekey is the only rebind, and the retired key
// stops being accepted afterwards.

func TestAdminRekeyRebindsAndRetiresTheOldKey(t *testing.T) {
	inst := newV1Install(t)
	opID, _, opKey := w57User(t, inst, "w57-rekey-op", "", "maintainer")
	pubOld, privOld := w57Key(t, 0x91)
	pubNew, privNew := w57Key(t, 0x92)
	if ans := w57Register(t, inst, opKey, "w57-rekey", privOld, pubOld); ans.Status != http.StatusOK {
		t.Fatalf("premise: register w57-rekey: %s", ans)
	}
	if _, err := inst.client.RekeyMachine("w57-rekey", pubNew); err != nil {
		t.Fatalf("admin rekey: %v", err)
	}
	w57CheckRow(t, inst, "w57-rekey", map[string]any{"public_key": pubNew, "operator_id": opID})

	body := w57JSON(t, map[string]any{"machine_id": "w57-rekey", "live_wi_ids": []string{"wi-old-key"}})
	live := w57Row(t, inst, "w57-rekey")["live_wi_ids"]
	if ans := w57Beat(t, inst, opKey, body, "w57-rekey", privOld, 0); ans.Status == http.StatusOK {
		t.Fatalf("heartbeat signed by the retired key was accepted: %s", ans)
	}
	w57CheckRow(t, inst, "w57-rekey", map[string]any{"public_key": pubNew, "live_wi_ids": live})

	if ans := w57Beat(t, inst, opKey, body, "w57-rekey", privNew, 0); ans.Status != http.StatusOK {
		t.Fatalf("heartbeat signed by the new key = %s, want 200", ans)
	}
}
