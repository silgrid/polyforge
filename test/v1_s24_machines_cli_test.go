// carries: internal/aihub/core/admin.go, internal/aihub/server/server.go, packages/hub/src/verbs/admin/ops.ts, packages/hub/src/aihub/client.ts

package test

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

// The dashboard consumes the raw Hub operation. Compare every field except
// heartbeat age, which can advance between the two requests.
func listedMachine(t *testing.T, inst *v1Install, stale bool) time.Time {
	t.Helper()
	raw := machineOperation(t, inst, inst.adminKey, "machinesList", "", false)
	wire, err := inst.client.ListMachinesRaw()
	if err != nil {
		t.Fatal(err)
	}
	decode := func(body []byte) map[string]any {
		t.Helper()
		var list struct {
			Count             int              `json:"count"`
			StaleAfterSeconds int              `json:"stale_after_seconds"`
			Machines          []map[string]any `json:"machines"`
		}
		if err := json.Unmarshal(body, &list); err != nil {
			t.Fatal(err)
		}
		if list.Count != 1 || list.StaleAfterSeconds != 300 || len(list.Machines) != 1 {
			t.Fatalf("expected one machine and the production five-minute threshold: %s", body)
		}
		row := list.Machines[0]
		if row["id"] != "m-s24" || row["stale"] != stale {
			t.Fatalf("want m-s24 stale=%t: %s", stale, body)
		}
		if _, present := row["runtime_version"]; present || bytes.Contains(body, []byte("runtime_version")) {
			t.Fatalf("unset runtime_version must be omitted: %s", body)
		}
		delete(row, "heartbeat_age_seconds")
		return row
	}
	row := decode(raw)
	if !reflect.DeepEqual(row, decode(wire)) {
		t.Fatalf("machinesList drifted from the wire: %s vs %s", raw, wire)
	}
	stamp, _ := row["last_heartbeat_at"].(string)
	at, err := time.Parse(time.RFC3339, stamp)
	if err != nil {
		t.Fatal(err)
	}
	return at
}

func TestMachinesListCLI(t *testing.T) {
	inst := newV1Install(t)
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	inst.client.SetMachineIdentity("m-s24", priv)
	res, err := inst.client.Heartbeat(aihubclient.MachineHeartbeat{
		MachineID: "m-s24",
		PublicKey: base64.StdEncoding.EncodeToString(pub),
		LiveWIIDs: []string{},
	})
	if err != nil {
		t.Fatalf("register heartbeat: %v", err)
	}
	if !res.Registered || res.MachineID != "m-s24" {
		t.Fatalf("first heartbeat did not register m-s24: %+v", res)
	}
	listedMachine(t, inst, false)
	checkPrimary(t, inst, inst.adminKey, "m-s24")

	// Force expiry without changing the server's stale window or waiting on a timer.
	stamp := time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano)
	db := w11DB(t, inst)
	defer db.Close()
	if _, err := db.Exec(`UPDATE machines SET last_heartbeat_at=? WHERE id=?`, stamp, "m-s24"); err != nil {
		t.Fatal(err)
	}
	stale := listedMachine(t, inst, true)
	if _, err := inst.client.Heartbeat(aihubclient.MachineHeartbeat{
		MachineID: "m-s24",
		LiveWIIDs: []string{},
	}); err != nil {
		t.Fatalf("refresh heartbeat: %v", err)
	}
	fresh := listedMachine(t, inst, false)
	if age := time.Since(fresh); !fresh.After(stale) || age < -time.Minute || age > 2*time.Minute {
		t.Fatalf("refresh did not move heartbeat from %v to near now: %v", stale, fresh)
	}

	_, writerKey := w11MintKey(t, inst, "s24-nonadmin")
	machineOperation(t, inst, writerKey, "machinesPrimary", "m-s24", true)
	checkPrimary(t, inst, writerKey, "")
	pf468Primary(t, inst, "m-s24")
	refused := string(machineOperation(t, inst, writerKey, "machinesList", "", true))
	for _, leak := range []string{"m-s24", "alive", "STALE", `"machines"`, "last_heartbeat_at"} {
		if strings.Contains(refused, leak) {
			t.Fatalf("non-admin refusal leaked %q: %s", leak, refused)
		}
	}
}
