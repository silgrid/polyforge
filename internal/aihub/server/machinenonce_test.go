package server

// machinenonce_test.go: the X-PF-Nonce form of the machine signature over
// real HTTP, on the heartbeat and on a signedMachine route: two
// byte-identical requests in one second both pass with their own nonces,
// the same nonce again is AUTH-401, a malformed nonce is AUTH-401, and the
// five-line form a host older than its AIHub signs (no X-PF-Nonce) is
// still accepted and still refused on a same-second repeat.

import (
	"bytes"
	"crypto/ed25519"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/machinesign"
)

const inboxPoll = "/api/v1/machines/inbox?faces=queries&wait=1ms"

func TestNonceSignedSameSecondRequestsBothAccepted(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-nonce", pub, priv)

	// A whole-second timestamp shared by every request below: a restart
	// inside one second resends exactly these bytes.
	ts := time.Now().Unix()
	beat := map[string]any{"machine_id": "m-nonce", "live_wi_ids": []string{"wi-n"}}
	n1, n2 := machinesign.NewNonce(), machinesign.NewNonce()
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-nonce", priv, ts, n1, beat); code != http.StatusOK {
		t.Fatalf("first beat = %d %s, want 200", code, body)
	}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-nonce", priv, ts, n2, beat); code != http.StatusOK {
		t.Fatalf("the same beat in the same second with its own nonce = %d %s, want 200", code, body)
	}
	code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-nonce", priv, ts, n1, beat)
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized || !strings.Contains(string(body), "replayed") {
		t.Fatalf("a replayed nonce beat = %d %s, want 401 replayed", code, body)
	}

	for i := 0; i < 2; i++ {
		if code, body := e.doSignedNonce(t, "GET", inboxPoll, e.key, "m-nonce", priv, ts, machinesign.NewNonce(), nil); code != http.StatusOK {
			t.Fatalf("same-second inbox poll %d with its own nonce = %d %s, want 200", i, code, body)
		}
	}
	n3 := machinesign.NewNonce()
	if code, body := e.doSignedNonce(t, "GET", inboxPoll, e.key, "m-nonce", priv, ts, n3, nil); code != http.StatusOK {
		t.Fatalf("inbox poll = %d %s, want 200", code, body)
	}
	code, body = e.doSignedNonce(t, "GET", inboxPoll, e.key, "m-nonce", priv, ts, n3, nil)
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized || !strings.Contains(string(body), "replayed") {
		t.Fatalf("a replayed nonce poll = %d %s, want 401 replayed", code, body)
	}

	for _, bad := range []string{strings.ToUpper(machinesign.NewNonce()), "abc", machinesign.NewNonce() + "0"} {
		if code, body := e.doSignedNonce(t, "GET", inboxPoll, e.key, "m-nonce", priv, ts, bad, nil); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
			t.Fatalf("a poll with the malformed nonce %q = %d %s, want 401", bad, code, body)
		}
	}
}

func TestFiveLineSignatureStillAcceptedAndReplayChecked(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-old", pub, priv) // doSigned: the five-line form

	ts := time.Now().Unix()
	beat := map[string]any{"machine_id": "m-old", "live_wi_ids": []string{"wi-o"}}
	if code, body := e.doSigned(t, "POST", hbPath, e.key, "m-old", priv, ts, beat); code != http.StatusOK {
		t.Fatalf("a five-line beat = %d %s, want 200", code, body)
	}
	code, body := e.doSigned(t, "POST", hbPath, e.key, "m-old", priv, ts, beat)
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized || !strings.Contains(string(body), "replayed") {
		t.Fatalf("a same-second five-line repeat = %d %s, want 401 replayed", code, body)
	}
	if code, body := e.doSigned(t, "GET", inboxPoll, e.key, "m-old", priv, ts, nil); code != http.StatusOK {
		t.Fatalf("a five-line inbox poll = %d %s, want 200", code, body)
	}
	code, body = e.doSigned(t, "GET", inboxPoll, e.key, "m-old", priv, ts, nil)
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized || !strings.Contains(string(body), "replayed") {
		t.Fatalf("a same-second five-line poll repeat = %d %s, want 401 replayed", code, body)
	}
	// The same machine may mix the two forms (a host upgraded meanwhile).
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-old", priv, ts, machinesign.NewNonce(), beat); code != http.StatusOK {
		t.Fatalf("the nonce form of the refused beat = %d %s, want 200", code, body)
	}
}

// sendSignature posts body to path with the given five-line signature
// spelled as given, so a test can resend one signature in another
// spelling.
func (e *srvEnv) sendSignature(t *testing.T, path, machineID string, ts int64, body any, sig string) (int, []byte) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest("POST", e.ts.URL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+e.key)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(machinesign.HeaderMachineID, machineID)
	req.Header.Set(machinesign.HeaderTimestamp, strconv.FormatInt(ts, 10))
	req.Header.Set(machinesign.HeaderSignature, sig)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	out, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, out
}

// The five-line form is checked by its signature: the same signature in
// another hex spelling (upper case, surrounding space) is the same
// signature and a replay, on the heartbeat and on a signedMachine route.
func TestFiveLineSignatureReplayIgnoresHexSpelling(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-case", pub, priv)
	ts := time.Now().Unix()
	sign := func(path string, body any) string {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		return machinesign.Sign(ed25519.PrivateKey(priv), "POST", path, raw, ts, "m-case", "")
	}

	beat := map[string]any{"machine_id": "m-case", "live_wi_ids": []string{"wi-case"}}
	sig := sign(hbPath, beat)
	if code, body := e.sendSignature(t, hbPath, "m-case", ts, beat, sig); code != http.StatusOK {
		t.Fatalf("a five-line beat = %d %s, want 200", code, body)
	}
	for _, spelled := range []string{strings.ToUpper(sig), " " + sig[:64] + strings.ToUpper(sig[64:]) + " "} {
		code, body := e.sendSignature(t, hbPath, "m-case", ts, beat, spelled)
		if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized || !strings.Contains(string(body), "replayed") {
			t.Fatalf("the accepted beat's signature respelled %q = %d %s, want 401 replayed", spelled, code, body)
		}
	}

	answer := "/api/v1/queries/q_case/answer"
	ans := map[string]any{"holder_machine": "m-case"}
	asig := sign(answer, ans)
	if code, body := e.sendSignature(t, answer, "m-case", ts, ans, strings.ToUpper(asig)); code != http.StatusNotFound {
		t.Fatalf("an upper-case five-line answer = %d %s, want it verified (404 unknown query)", code, body)
	}
	code, body := e.sendSignature(t, answer, "m-case", ts, ans, asig)
	if code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized || !strings.Contains(string(body), "replayed") {
		t.Fatalf("the same answer signature in lower case = %d %s, want 401 replayed", code, body)
	}
}
