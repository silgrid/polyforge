package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"strings"

	"github.com/silgrid/polyforge/conformance/go/aihubcall"
	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
)

type step struct {
	As string `json:"as"`
	aihubcall.Call
}

func main() {
	base := flag.String("base", "", "AIHub base URL")
	keyFile := flag.String("key-file", "", "file holding the admin API key")
	machineID := flag.String("machine-id", "", "machine id of the admin client")
	seedHex := flag.String("seed-hex", "", "Ed25519 seed (hex) of the admin client's machine key")
	flag.Parse()
	key, err := os.ReadFile(*keyFile)
	if err != nil {
		fmt.Fprintln(os.Stderr, "runner:", err)
		os.Exit(2)
	}
	seed, err := hex.DecodeString(*seedHex)
	if err != nil || len(seed) != ed25519.SeedSize {
		fmt.Fprintln(os.Stderr, "runner: --seed-hex is not a 32-byte hex seed")
		os.Exit(2)
	}
	admin := aihubclient.New(*base, strings.TrimSpace(string(key)))
	admin.SetMachineIdentity(*machineID, ed25519.NewKeyFromSeed(seed))
	clients := map[string]*aihubclient.Client{
		"admin": admin,
		"anon":  aihubclient.New(*base, ""),
		"bogus": aihubclient.New(*base, "pf_k1_bogusbogusbogusbogus"),
	}
	raw, err := io.ReadAll(os.Stdin)
	if err != nil {
		fmt.Fprintln(os.Stderr, "runner:", err)
		os.Exit(2)
	}
	var steps []step
	if err := json.Unmarshal(raw, &steps); err != nil {
		fmt.Fprintln(os.Stderr, "runner: calls:", err)
		os.Exit(2)
	}
	results := make([]aihubcall.Result, 0, len(steps))
	for _, s := range steps {
		c := clients[s.As]
		if c == nil {
			c = admin
		}
		results = append(results, aihubcall.Invoke(c, s.Call))
	}
	out, err := json.Marshal(results)
	if err != nil {
		fmt.Fprintln(os.Stderr, "runner:", err)
		os.Exit(2)
	}
	os.Stdout.Write(append(out, '\n'))
}
