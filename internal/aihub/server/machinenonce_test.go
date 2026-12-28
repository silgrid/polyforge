package server

import (
	"net/http"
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

	// One timestamp for every request below: a restart inside one second resends
	// exactly these bytes.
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

func TestRequestWithoutNonceRefused(t *testing.T) {
	e := newSrvEnv(t)
	pub, priv := machineKey(t)
	e.registerSigned(t, e.key, "m-old", pub, priv)

	live := e.machineRow(t, "m-old", "live_wi_ids")
	beat := map[string]any{"machine_id": "m-old", "live_wi_ids": []string{"wi-o"}}
	if code, body := e.doSignedNonce(t, "POST", hbPath, e.key, "m-old", priv, 0, "", beat); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("a beat without a nonce = %d %s, want 401", code, body)
	}
	if got := e.machineRow(t, "m-old", "live_wi_ids"); got != live {
		t.Fatalf("the refused beat changed live_wi_ids: %q", got)
	}
	if code, body := e.doSignedNonce(t, "GET", inboxPoll, e.key, "m-old", priv, 0, "", nil); code != http.StatusUnauthorized || errCodeOf(body) != api.ErrAuthUnauthorized {
		t.Fatalf("an inbox poll without a nonce = %d %s, want 401", code, body)
	}
}
