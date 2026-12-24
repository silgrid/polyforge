package test

// w56_messages_acceptance_test.go: the real-binary acceptance suite for
// (delivery/read cursor split, `pf msg ack`, `list --before`,
// unread excluding self). Authored BEFORE `code` against
// `artifacts/spec.md` + `artifacts/plan.md` only: every scenario drives the
// shipped `aihub` and `pf` binaries as real processes and asserts on real
// wire/DB state, so the baseline reds are assertion-level (a missing verb or
// route answers non-zero/404/CORE-400), never build-level.
//
// Scenario document: artifacts/e2e-scenarios.md (W56-S1..W56-S5).

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

// w56Pair creates two human members plus their keys.
func w56Pair(t *testing.T, inst *v1Install) (string, string, string, string) {
	t.Helper()
	alice, aliceKey := w11MintKey(t, inst, "w56-alice")
	bob, bobKey := w11MintKey(t, inst, "w56-bob")
	return alice, aliceKey, bob, bobKey
}

// w56Send sends one message as the given key and returns the stored row.
func w56Send(t *testing.T, url, key, to, text string) api.Message {
	t.Helper()
	raw, err := aihubclient.New(url, key).SendMessage(api.SendMessage{To: to, Text: text})
	if err != nil {
		t.Fatalf("send %q: %v", text, err)
	}
	var msg api.Message
	if err := json.Unmarshal(raw, &msg); err != nil {
		t.Fatalf("send answer %q: %v (%s)", text, err, raw)
	}
	return msg
}

// w56Unread reads one conversation's unread count through the real CLI.
func w56Unread(t *testing.T, inst *v1Install, key, conv string) int {
	t.Helper()
	out, code := w11PfAs(t, inst, key, "--json", "msg", "list")
	if code != 0 {
		t.Fatalf("pf msg list exit %d: %s", code, out)
	}
	var ans struct {
		Conversations []struct {
			ID     string `json:"id"`
			Unread int    `json:"unread"`
		} `json:"conversations"`
	}
	if err := json.Unmarshal([]byte(out), &ans); err != nil {
		t.Fatalf("pf msg list answer: %v (%s)", err, out)
	}
	for _, c := range ans.Conversations {
		if c.ID == conv {
			return c.Unread
		}
	}
	t.Fatalf("conversation %s is not in the caller's list: %s", conv, out)
	return -1
}

// w56Ack runs the real acknowledgment verb and answers output + exit code.
func w56Ack(t *testing.T, inst *v1Install, key string, args ...string) (string, int) {
	t.Helper()
	return w11PfAs(t, inst, key, append([]string{"--json", "msg", "ack"}, args...)...)
}

// W56-S1: acknowledging moves the read cursor; own messages are never unread.
func TestAckAdvancesTheReadCursorOnly(t *testing.T) {
	inst := newV1Install(t)
	alice, aliceKey, bob, bobKey := w56Pair(t, inst)
	own := w56Send(t, inst.url, aliceKey, bob, "w56 s1 own")
	w56Send(t, inst.url, bobKey, alice, "w56 s1 peer a")
	last := w56Send(t, inst.url, bobKey, alice, "w56 s1 peer b")
	conv := own.ConversationID

	if got := w56Unread(t, inst, aliceKey, conv); got != 2 {
		t.Fatalf("unread before ack = %d, want 2 (own message excluded)", got)
	}
	if out, code := w56Ack(t, inst, aliceKey, conv); code != 0 {
		t.Fatalf("pf msg ack <conversation> exit %d: %s", code, out)
	}
	if got := w56Unread(t, inst, aliceKey, conv); got != 0 {
		t.Fatalf("unread after ack-to-newest = %d, want 0", got)
	}

	// A newer message arrives, then a repeated and a backward ack are no-ops.
	newest := w56Send(t, inst.url, bobKey, alice, "w56 s1 peer c")
	if newest.Seq <= last.Seq {
		t.Fatalf("new message seq %d did not advance past %d", newest.Seq, last.Seq)
	}
	if out, code := w56Ack(t, inst, aliceKey, conv, "--seq", fmt.Sprint(last.Seq)); code != 0 {
		t.Fatalf("backward ack exit %d: %s", code, out)
	}
	if got := w56Unread(t, inst, aliceKey, conv); got != 1 {
		t.Fatalf("unread after a backward ack = %d, want 1 (the newer message stays unread)", got)
	}
	if out, code := w56Ack(t, inst, aliceKey, conv, "--seq", fmt.Sprint(newest.Seq)); code != 0 {
		t.Fatalf("ack to newest exit %d: %s", code, out)
	}
	if got := w56Unread(t, inst, aliceKey, conv); got != 0 {
		t.Fatalf("unread after ack --seq %d = %d, want 0", newest.Seq, got)
	}
}
