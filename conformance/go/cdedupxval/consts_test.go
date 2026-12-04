// Package cdedupxval pins the Go values of the common/protocol string constants and api.SessionFingerprint that
// @polyforge/pf-core/contract carries by hand (polyforge#286 dev.29 CDEDUP: one copy for the runtime and the
// observer). conformance/tables/cdedup-protocol-consts.json is written by
// `PF_WRITE_CDEDUP_CONSTS=1 GOWORK=off go test ./conformance/go/cdedupxval` and pinned by the same test without
// the switch; packages/pf-core's test/contract-protocol-consts.test.ts compares the TS values with it. The package
// reads only exported names; it is deleted with the Go engine, its table stays.
package cdedupxval

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/silgrid/polyforge/internal/common/api"
	"github.com/silgrid/polyforge/internal/common/protocol"
)

var tablePath = filepath.Join("..", "..", "..", "conformance", "tables", "cdedup-protocol-consts.json")

type fingerprint struct {
	In  string `json:"in"`
	Out string `json:"out"`
}

type table struct {
	Comment      string            `json:"comment"`
	Protocol     map[string]string `json:"protocol"`
	Fingerprints []fingerprint     `json:"fingerprints"`
}

func build() table {
	t := table{
		Comment: "Go values of the common/protocol constants and api.SessionFingerprint that @polyforge/pf-core/contract carries (polyforge#286 dev.29 CDEDUP). Written by PF_WRITE_CDEDUP_CONSTS=1 GOWORK=off go test ./conformance/go/cdedupxval.",
		Protocol: map[string]string{
			"RTStarted":            string(protocol.RTStarted),
			"RTRecovered":          string(protocol.RTRecovered),
			"RTFinished":           string(protocol.RTFinished),
			"OBNeedsRecovery":      string(protocol.OBNeedsRecovery),
			"OBSuperseded":         string(protocol.OBSuperseded),
			"RecoverDeath":         protocol.RecoverDeath,
			"RecoverDriverStalled": protocol.RecoverDriverStalled,
			"FinishWrapped":        protocol.FinishWrapped,
			"FinishFailed":         protocol.FinishFailed,
			"FinishBlocked":        protocol.FinishBlocked,
			"FinishPaused":         protocol.FinishPaused,
			"FinishSuperseded":     protocol.FinishSuperseded,
		},
	}
	for _, in := range []string{"", "s", "sess_0123456789abcdef", "会话-ü", "a\x00b"} {
		t.Fingerprints = append(t.Fingerprints, fingerprint{In: in, Out: api.SessionFingerprint(in)})
	}
	return t
}

func TestCDEDUPProtocolConstsAreCurrent(t *testing.T) {
	b, err := json.MarshalIndent(build(), "", " ")
	if err != nil {
		t.Fatal(err)
	}
	b = append(b, '\n')
	if os.Getenv("PF_WRITE_CDEDUP_CONSTS") == "1" {
		if err := os.WriteFile(tablePath, b, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	cur, err := os.ReadFile(tablePath)
	if err != nil || !bytes.Equal(cur, b) {
		t.Fatalf("%s is stale: run `PF_WRITE_CDEDUP_CONSTS=1 GOWORK=off go test ./conformance/go/cdedupxval` from the repository root", tablePath)
	}
}
