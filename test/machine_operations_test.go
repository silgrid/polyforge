// carries: packages/hub/src/verbs/admin/ops.ts, packages/hub/src/aihub/client.ts, apps/station/src/engine/hub-transport.ts

package test

import (
	"bytes"
	"encoding/json"
	"os/exec"
	"testing"
)

// Exercise the dashboard and settings operations with the station's HTTP transport.
// Only fixture input on stdin carries the temporary Hub key.
const machineOperations = `
import { readFileSync } from 'node:fs';
import { AihubClient, AihubError, machinesList, machinesPrimary, whoami } from '@polyforge/hub';
import { httpTransport } from './apps/station/src/engine/hub-transport.ts';
const [url, key, op, machine] = JSON.parse(readFileSync(0, 'utf8'));
const ctx = { hub: new AihubClient(url, key, { transport: httpTransport }) };
try {
  process.stdout.write(await ({ machinesList, machinesPrimary, whoami })[op](ctx, { machine }));
} catch (e) {
  if (!(e instanceof AihubError) || e.code !== 'AUTH-403') throw e;
  process.stderr.write(e.message);
  process.exitCode = 1;
}`

func machineOperation(t *testing.T, inst *v1Install, key, op, machine string, forbidden bool) []byte {
	t.Helper()
	input, err := json.Marshal([]string{inst.url, key, op, machine})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("node", "--conditions=source", "--input-type=module", "-e", machineOperations)
	cmd.Dir = ".."
	cmd.Stdin = bytes.NewReader(input)
	out, err := cmd.Output()
	if refused, ok := err.(*exec.ExitError); ok {
		if !forbidden || len(out) != 0 || !bytes.HasPrefix(refused.Stderr, []byte("AUTH-403")) {
			t.Fatalf("%s: %v: %s", op, err, refused.Stderr)
		}
		return refused.Stderr
	}
	if err != nil || forbidden {
		t.Fatalf("%s: wanted forbidden=%t, got %v", op, forbidden, err)
	}
	return out
}
