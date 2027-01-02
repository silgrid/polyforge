package test

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func occupyLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	return ln.Addr().(*net.TCPAddr).Port
}

func installStationPortShim(t *testing.T, occupiedPort, occupiedCount int) func() []int {
	t.Helper()
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("look up node: %v", err)
	}
	root := v1Root(t)
	dir := t.TempDir()
	portsFile := filepath.Join(dir, "ports.log")
	shimPath := filepath.Join(dir, "port-shim.mjs")
	defaultWS := t.TempDir()
	defaultState := filepath.Join(t.TempDir(), "station-state")
	stationEnv := filepath.Join(root, "tools", "gate", "lib", "station-env.mjs")
	script := fmt.Sprintf(`import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const logPath = %s;
const occupiedPort = %d;
const occupiedCount = %d;
const stationEnv = %s;
const defaultState = %s;

let seen = 0;
try {
  const raw = readFileSync(logPath, 'utf8').trim();
  seen = raw ? raw.split('\n').length : 0;
} catch {}

if (seen < occupiedCount) {
  process.env.PF_STATION_PORT = String(occupiedPort);
  process.env.PF_STATION_ORIGIN = 'http://127.0.0.1:' + occupiedPort;
  process.env.PF_STATION_PASSWORD ||= 'gate-station';
} else {
  await import(pathToFileURL(stationEnv).href);
}
process.env.PF_STATION_STATE ||= defaultState;
appendFileSync(logPath, process.env.PF_STATION_PORT + '\n');
`, strconv.Quote(portsFile), occupiedPort, occupiedCount, strconv.Quote(stationEnv), strconv.Quote(defaultState))
	if err := os.WriteFile(shimPath, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	prev := underTest
	underTest = tsStationHost{
		argv: []string{
			"/usr/bin/env",
			"PF_STATION_PASSWORD=gate-station",
			"PF_STATION_WORKSPACE=" + defaultWS,
			node,
			"--import", shimPath,
			"--conditions=source",
			filepath.Join(root, "apps", "station", "src", "src.ts"),
		},
	}
	t.Cleanup(func() { underTest = prev })
	return func() []int {
		t.Helper()
		raw, err := os.ReadFile(portsFile)
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			t.Fatalf("read recorded ports: %v", err)
		}
		var out []int
		for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
			if line == "" {
				continue
			}
			p, err := strconv.Atoi(line)
			if err != nil {
				t.Fatalf("parse recorded port %q: %v", line, err)
			}
			out = append(out, p)
		}
		return out
	}
}

func assertRetriedPorts(t *testing.T, ports []int, occupiedPort int) {
	t.Helper()
	if len(ports) != 2 || ports[0] != occupiedPort || ports[1] == occupiedPort {
		t.Fatalf("attempted ports = %v, want [%d, P2 != %d]", ports, occupiedPort, occupiedPort)
	}
}

func TestStationPortRetry(t *testing.T) {
	inst := newV1Install(t)

	t.Run("v1_daemon_start", func(t *testing.T) {
		p1 := occupyLoopbackPort(t)
		readPorts := installStationPortShim(t, p1, 1)
		d := newV1Daemon(t, inst)
		d.start()
		assertRetriedPorts(t, readPorts(), p1)
		code, body := w348UDS(t, d.sock, "GET", "/status", nil, "")
		if code != 200 {
			t.Fatalf("GET /status = %d (%s), want 200", code, body)
		}
	})

	t.Run("v3_start_daemon", func(t *testing.T) {
		p1 := occupyLoopbackPort(t)
		readPorts := installStationPortShim(t, p1, 1)
		sock := filepath.Join(shortTmp(t, "v3retry"), "d.sock")
		dataDir := t.TempDir()
		d := v3StartDaemon(t, inst, sock, dataDir, dataDir, "m-port-retry-v3")
		assertRetriedPorts(t, readPorts(), p1)
		code, body := w348UDS(t, d.sock, "GET", "/status", nil, "")
		if code != 200 {
			t.Fatalf("GET /status = %d (%s), want 200", code, body)
		}
	})

	t.Run("w348_host_start", func(t *testing.T) {
		p1 := occupyLoopbackPort(t)
		readPorts := installStationPortShim(t, p1, 1)
		h := w348NewHost(t)
		h.writeHost(inst.url, inst.adminKey, 1, []w348WS{{path: t.TempDir(), projects: []string{v1Project}}})
		h.start(30 * time.Second)
		assertRetriedPorts(t, readPorts(), p1)
		code, body := w348UDS(t, h.sock, "GET", "/status", nil, "")
		if code != 200 {
			t.Fatalf("GET /status = %d (%s), want 200", code, body)
		}
	})

	t.Run("gone_rig_crashpoint_and_relaunch", func(t *testing.T) {
		r := newGoneRig(t)
		r.restore(t)
		r.h.stop()
		r.earlierLogs = r.stationLog()

		p1 := occupyLoopbackPort(t)
		readPorts := installStationPortShim(t, p1, 1)
		r.launchUntilCrash(t, "supersede.between", 60*time.Second)
		assertRetriedPorts(t, readPorts(), p1)

		p2 := occupyLoopbackPort(t)
		readRelaunchPorts := installStationPortShim(t, p2, 1)
		r.relaunch(t)
		assertRetriedPorts(t, readRelaunchPorts(), p2)
		code, body := w348UDS(t, r.h.sock, "GET", "/status", nil, "")
		if code != 200 {
			t.Fatalf("GET /status = %d (%s), want 200", code, body)
		}
	})

	t.Run("all_five_ports_occupied", func(t *testing.T) {
		p1 := occupyLoopbackPort(t)
		readPorts := installStationPortShim(t, p1, 5)
		cfg := w113ConfigFile(t, "", inst.url, inst.adminKey, "", []w113WS{{key: t.TempDir(), projects: []string{v1Project}}})
		d := w113NewDaemon(t, inst, w113DOptConfig(cfg))
		served, output, code := d.boot(30 * time.Second)
		if served {
			d.stop()
			t.Fatal("daemon started despite all 5 ports being occupied")
		}
		if code == 0 || !strings.Contains(output, "Could not listen on the configured workstation address") {
			t.Fatalf("unexpected boot result: exit %d (log tail: %s)", code, output)
		}
		ports := readPorts()
		if len(ports) != 5 {
			t.Fatalf("attempted ports = %v (count %d), want 5 attempts", ports, len(ports))
		}
		for i, p := range ports {
			if p != p1 {
				t.Fatalf("attempt %d used port %d, want occupied %d", i+1, p, p1)
			}
		}
	})

	t.Run("non_port_error_no_retry", func(t *testing.T) {
		p1 := occupyLoopbackPort(t)
		readPorts := installStationPortShim(t, p1, 0)
		cfg := w113ConfigFile(t, "", inst.url, inst.adminKey, "", []w113WS{{key: t.TempDir(), projects: []string{v1Project}}})
		d := w113NewDaemon(t, inst, w113DOptConfig(cfg))
		d.workspace = filepath.Join(t.TempDir(), "missing-workspace")
		served, output, code := d.boot(30 * time.Second)
		if served {
			d.stop()
			t.Fatal("daemon started with missing PF_STATION_WORKSPACE")
		}
		if code == 0 || !strings.Contains(output, "PF_STATION_WORKSPACE") {
			t.Fatalf("unexpected non-port boot result: exit %d (log tail: %s)", code, output)
		}
		ports := readPorts()
		if len(ports) != 1 {
			t.Fatalf("attempted ports = %v (count %d), want 1 attempt without retry", ports, len(ports))
		}
	})
}
