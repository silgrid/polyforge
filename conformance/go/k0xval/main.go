// Command k0xval is the Go side of the K0 cross-implementation test (polyforge#286 dev.29 K0):
// packages/pf-engine's test/k0xval.test.ts builds it, feeds it a JSON list of calls on stdin and compares every
// answer with the TS port's answer to the same call — stepmem's Check, SecretValueDefect and IdempotencyKey
// (@polyforge/pf-core/stepmem) and spawn's PiSubagents, EnvParamName and MessageText
// (@polyforge/pf-engine/spawn).
//
// It calls only the exported API of internal/common/stepmem and internal/common/spawn. It is deleted with the Go
// engine it exercises (or turned into frozen vectors first).
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/silgrid/polyforge/internal/common/spawn"
	"github.com/silgrid/polyforge/internal/common/stepmem"
)

// call is one requested call; the fields a call does not use stay zero.
type call struct {
	Op      string            `json:"op"`
	Type    string            `json:"type"`
	Title   string            `json:"title"`
	Tags    []string          `json:"tags"`
	Body    string            `json:"body"`
	Text    string            `json:"text"`
	WI      string            `json:"wi"`
	Step    string            `json:"step"`
	Attempt int               `json:"attempt"`
	Params  map[string]string `json:"params"`
	Name    string            `json:"name"`
	Key     string            `json:"key"`
}

// answer is one call's result: Out is the string result, On/Err the switch's.
type answer struct {
	Out string `json:"out"`
	On  bool   `json:"on"`
	Err string `json:"err"`
}

func main() {
	var calls []call
	if err := json.NewDecoder(os.Stdin).Decode(&calls); err != nil {
		fmt.Fprintln(os.Stderr, "k0xval:", err)
		os.Exit(2)
	}
	out := make([]answer, 0, len(calls))
	for _, c := range calls {
		var a answer
		switch c.Op {
		case "check":
			a.Out = stepmem.Check(c.Type, c.Title, c.Tags, c.Body)
		case "secret":
			a.Out = stepmem.SecretValueDefect(c.Text)
		case "key":
			a.Out = stepmem.IdempotencyKey(c.WI, c.Step, c.Attempt)
		case "pisub":
			on, err := spawn.PiSubagents(c.Params)
			a.On = on
			if err != nil {
				a.Err = err.Error()
			}
		case "envparam":
			a.Out = spawn.EnvParamName(c.Name)
		case "msgtext":
			a.Out = spawn.MessageText(spawn.Message{Key: c.Key, Text: c.Text})
		default:
			fmt.Fprintln(os.Stderr, "k0xval: unknown op", c.Op)
			os.Exit(2)
		}
		out = append(out, a)
	}
	if err := json.NewEncoder(os.Stdout).Encode(out); err != nil {
		fmt.Fprintln(os.Stderr, "k0xval:", err)
		os.Exit(2)
	}
}
