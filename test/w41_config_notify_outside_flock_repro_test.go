// carries: apps/station/src/assemble.ts, apps/station/src/settings/settings-service.ts, apps/station/src/settings/reload.ts, packages/kernel/src/writelock.ts
package test

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"os"
	"os/exec"
	"testing"
	"time"
)

// Keep the engine dispatch pending while a second process writes the same section.
// The station's own settings service must release the file lock before notification.
const w41Notify = `
import { assembleCalls } from './apps/station/src/assemble.ts';
import { createSettingsService } from './apps/station/src/settings/settings-service.ts';
import { configFile } from '@polyforge/settings';
import { once } from 'node:events';
const path = process.argv[1];
const engine = { async dispatch(req, who) {
  if (req.method !== 'POST' || req.path !== '/config/reload' || who.profile !== 'default') throw new Error('wrong reload target');
  process.stdout.write('reload\n');
  await once(process.stdin, 'data');
  process.stdin.pause();
  return {status: 200, headers: {'content-type':'application/json'}, body: Buffer.from('{"outcomes":[{"key":"claude_bin","class":"live","status":"applied"}]}')};
}};
const pf = assembleCalls({engine: () => engine, configPath: path, env: process.env});
const settings = createSettingsService({pf, cwd: process.cwd(), selectPi: () => undefined});
const {cas} = configFile(path).read('host');
const result = await settings.write({kind:'host',cas,patch:{claude_bin:'/opt/w41-new-claude'}}, () => {});
if (result.kind !== 'host') throw new Error('missing host write acknowledgment');
`

func TestConfigNotifyOutsideWriterFlock(t *testing.T) {
	cfg := fixtureConfig(t, "", map[string]any{"max_jobs": 3}, nil, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "--conditions=source", "--input-type=module", "-e", w41Notify, cfg)
	cmd.Dir = v1Root(t)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = stdin.Close()
		if err := cmd.Wait(); err != nil {
			t.Errorf("settings writer: %v: %s", err, stderr.String())
		}
	}()
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "reload\n" {
		t.Fatalf("missing reload notification: %q (%v)", line, err)
	}
	if _, err := os.Stat(cfg + ".wlock"); !os.IsNotExist(err) {
		t.Fatalf("writer lock at notification: %v", err)
	}
	host, cas := fixtureSection(t, cfg, "host")
	if host["claude_bin"] != "/opt/w41-new-claude" {
		t.Fatal("reload preceded write")
	}
	if err := fixtureUpdate(t, cfg, "host", map[string]any{"max_jobs": 4}, cas); err != nil {
		t.Fatal(err)
	}
	host, _ = fixtureSection(t, cfg, "host")
	if host["max_jobs"] != float64(4) || host["claude_bin"] != "/opt/w41-new-claude" {
		t.Fatal("concurrent write was lost")
	}
	if _, err := io.WriteString(stdin, "continue\n"); err != nil {
		t.Fatal(err)
	}
}
