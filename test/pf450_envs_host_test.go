// carries: packages/pf-station/src/envs/*, packages/pf-cli/src/verbs/exec/envs.ts, packages/pf-station/src/engine/station.ts

package test

// pf450_envs_host_test.go: a personal environment deployed on processes
// only — one real AIHub, one station, `pf ops envs` against its socket, a
// project repository declaring `.polyforge/envs/dev.json`.
//
//   - a deploy lacking a credential is refused naming it, and runs nothing;
//   - the credential, set from stdin, reaches the deploy's process (the
//     sha256 it writes outside the checkout matches) and nothing else: not
//     the CLI's output, the station's data dir or log, and no byte of the
//     AIHub's data dir (its database with every table, WAL included); the
//     work item's attrs env_deploy records the run;
//   - a station killed mid-deploy restarts with the run `interrupted`, the
//     deploy's process group killed, and the environment free to deploy
//     again; nothing reruns by itself.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/silgrid/polyforge/conformance/go/oracle/aihubclient"
	"github.com/silgrid/polyforge/internal/common/api"
)

const pf450Token = "pf450-cred-Hq7Lx2Vb9Rz4Kt6M"

// pf450Remote is a project repository declaring the personal environment
// dev: its deploy writes the credential's sha256 under $OUT_DIR, echoes the
// credential, and while $OUT_DIR/hold exists records its pid and waits.
func pf450Remote(t *testing.T) taskRemote {
	t.Helper()
	dir := t.TempDir()
	gitRun(t, dir, "init", "-b", "main")
	deploy := `printf %s "$DEPLOY_TOKEN" | sha256sum | cut -d" " -f1 > "$OUT_DIR/token.sha"; echo "deploying with $DEPLOY_TOKEN"; ` +
		`if [ -f "$OUT_DIR/hold" ]; then echo $$ > "$OUT_DIR/pid"; while [ -f "$OUT_DIR/hold" ]; do sleep 0.1; done; fi`
	decl, err := json.Marshal(map[string]any{
		"format": "pf-env/1", "kind": "personal",
		"deploy":      map[string]any{"run": deploy, "timeout_minutes": 5},
		"vars":        []map[string]string{{"name": "OUT_DIR", "purpose": "where the test deploy writes"}},
		"credentials": []map[string]string{{"name": "DEPLOY_TOKEN", "purpose": "the test deploy key"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, ".polyforge", "envs"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".polyforge", "envs", "dev.json"), decl, 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "add", ".")
	gitRun(t, dir, "commit", "-m", "declare dev")
	return taskRemote{dir: dir, url: "file://" + dir, head: strings.TrimSpace(gitRun(t, dir, "rev-parse", "HEAD"))}
}

// pf450Pf runs `pf ops envs ...` as a human session through d's socket,
// with stdin.
func pf450Pf(t *testing.T, inst *v1Install, d *v1Daemon, stdin string, args ...string) (string, string, int) {
	t.Helper()
	home := t.TempDir()
	cmd := exec.Command(inst.pfPath, append([]string{"--config", hermeticConfigPath(t), "ops", "envs"}, args...)...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"), "HOME=" + home, "XDG_CONFIG_HOME=" + filepath.Join(home, ".config"),
		"PF_SERVER=" + inst.url, "PF_API_KEY=" + inst.adminKey, "PF_USER_ID=usr_root", "PF_DAEMON_SOCKET=" + d.sock,
	}
	v1BusinessCmd(t, cmd)
	cmd.Stdin = strings.NewReader(stdin)
	var out, errOut strings.Builder
	cmd.Stdout, cmd.Stderr = &out, &errOut
	code := 0
	if err := cmd.Run(); err != nil {
		ee, ok := err.(*exec.ExitError)
		if !ok {
			t.Fatalf("pf ops envs %v: %v", args, err)
		}
		code = ee.ExitCode()
	}
	return out.String(), errOut.String(), code
}

func pf450MustPf(t *testing.T, inst *v1Install, d *v1Daemon, stdin string, args ...string) string {
	t.Helper()
	out, errOut, code := pf450Pf(t, inst, d, stdin, args...)
	if code != 0 {
		t.Fatalf("pf ops envs %v: exit %d\n%s%s\n%s", args, code, out, errOut, d.logTail())
	}
	return out
}

// pf450Leaks names every file under root whose bytes carry needle.
func pf450Leaks(t *testing.T, root, needle string) []string {
	t.Helper()
	var hits []string
	_ = filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil || !info.Mode().IsRegular() {
			return nil
		}
		if raw, err := os.ReadFile(path); err == nil && bytes.Contains(raw, []byte(needle)) {
			hits = append(hits, path)
		}
		return nil
	})
	return hits
}

// pf450TableDump answers every row of every table of the AIHub database as text.
func pf450TableDump(t *testing.T, inst *v1Install) string {
	t.Helper()
	db := w11DB(t, inst)
	defer db.Close()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type='table'`)
	if err != nil {
		t.Fatal(err)
	}
	var tables []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		tables = append(tables, n)
	}
	rows.Close()
	var b strings.Builder
	for _, table := range tables {
		r, err := db.Query(`SELECT * FROM "` + table + `"`)
		if err != nil {
			t.Fatalf("dump %s: %v", table, err)
		}
		cols, _ := r.Columns()
		for r.Next() {
			vals := make([]any, len(cols))
			ptrs := make([]any, len(cols))
			for i := range vals {
				ptrs[i] = &vals[i]
			}
			if err := r.Scan(ptrs...); err != nil {
				t.Fatal(err)
			}
			for _, v := range vals {
				switch x := v.(type) {
				case []byte:
					b.Write(x)
				case string:
					b.WriteString(x)
				}
				b.WriteByte('\t')
			}
			b.WriteByte('\n')
		}
		r.Close()
	}
	if !strings.Contains(b.String(), "env_deploy") {
		t.Fatalf("the dump carries no env_deploy: the evidence was not written, or the dump read nothing")
	}
	return b.String()
}

func TestPF450EnvDeployCredentialStaysInTheDeployProcess(t *testing.T) {
	remote := pf450Remote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "app", URL: remote.url}})
	d := newV1Daemon(t, inst)
	d.start()
	outDir := t.TempDir()
	pf450MustPf(t, inst, d, "", "set", "dev", "OUT_DIR="+outDir)

	// ③ a missing credential: refused by name, nothing ran
	out, errOut, code := pf450Pf(t, inst, d, "", "deploy", "dev")
	if code == 0 || !strings.Contains(errOut, "env dev: missing credential DEPLOY_TOKEN") || strings.Contains(errOut, "OUT_DIR") {
		t.Fatalf("a deploy without its credential: exit %d\n%s%s", code, out, errOut)
	}
	if _, err := os.Stat(filepath.Join(outDir, "token.sha")); err == nil {
		t.Fatal("the refused deploy ran")
	}

	got := pf450MustPf(t, inst, d, pf450Token+"\n", "credential", "set", "dev", "DEPLOY_TOKEN")
	if strings.Contains(got, pf450Token) {
		t.Fatalf("credential set echoes the value: %s", got)
	}
	raw, err := inst.client.CreateWorkItem(aihubclient.CreateWorkItemRequest{Project: v1Project, Goal: "pf450 deploy evidence"})
	if err != nil {
		t.Fatal(err)
	}
	var wi struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &wi); err != nil {
		t.Fatal(err)
	}
	out = pf450MustPf(t, inst, d, "", "deploy", "dev", "--wi", wi.ID)
	showOut := pf450MustPf(t, inst, d, "", "show", "dev")

	// ① the deploy process had the credential
	sha, err := os.ReadFile(filepath.Join(outDir, "token.sha"))
	sum := sha256.Sum256([]byte(pf450Token))
	if err != nil || strings.TrimSpace(string(sha)) != hex.EncodeToString(sum[:]) {
		t.Fatalf("the deploy's credential hash %q (%v), want sha256 of the credential", sha, err)
	}
	if !strings.Contains(out, "at "+remote.head[:12]+": ok") || !strings.Contains(out, "deploying with [masked credential]") {
		t.Fatalf("pf ops envs deploy printed:\n%s", out)
	}
	// ② nowhere else
	for what, text := range map[string]string{"deploy output": out, "show output": showOut, "daemon log": v1ReadString(d.logPath), "AIHub table dump": pf450TableDump(t, inst)} {
		if strings.Contains(text, pf450Token) {
			t.Errorf("the %s carries the credential", what)
		}
	}
	for _, root := range []string{inst.dataDir, d.dataDir, d.workspace} {
		if hits := pf450Leaks(t, root, pf450Token); len(hits) > 0 {
			t.Errorf("files carry the credential: %v", hits)
		}
	}
	item, err := inst.client.GetWorkItem(wi.ID)
	if err != nil {
		t.Fatal(err)
	}
	rawEv, _ := json.Marshal(item.Attrs["env_deploy"])
	var view struct {
		Attrs struct {
			EnvDeploy []map[string]string `json:"env_deploy"`
		} `json:"attrs"`
	}
	if err := json.Unmarshal([]byte(`{"attrs":{"env_deploy":`+string(rawEv)+`}}`), &view); err != nil {
		t.Fatalf("attrs env_deploy %s: %v", rawEv, err)
	}
	ev := view.Attrs.EnvDeploy
	if len(ev) != 1 || ev[0]["env"] != "dev" || ev[0]["result"] != "ok" || ev[0]["commit"] != remote.head || ev[0]["machine"] != d.machineID || ev[0]["kind"] != "personal" || len(ev[0]) != 6 {
		t.Fatalf("attrs env_deploy = %v, want one ok run of dev at %s by %s", ev, remote.head, d.machineID)
	}
}

func pf450Alive(pid int) bool {
	return syscall.Kill(pid, 0) == nil
}

func TestPF450EnvDeployKill9MarksInterruptedAndFreesTheLock(t *testing.T) {
	remote := pf450Remote(t)
	inst := newV1InstallRepos(t, []api.ProjectRepo{{Name: "app", URL: remote.url}})
	d := newV1Daemon(t, inst)
	d.start()
	outDir := t.TempDir()
	setValues := func(d *v1Daemon) {
		pf450MustPf(t, inst, d, "", "set", "dev", "OUT_DIR="+outDir)
		pf450MustPf(t, inst, d, pf450Token, "credential", "set", "dev", "DEPLOY_TOKEN")
	}
	setValues(d)
	if err := os.WriteFile(filepath.Join(outDir, "hold"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _, _ = pf450Pf(t, inst, d, "", "deploy", "dev")
	}()
	var pid int
	for end := time.Now().Add(60 * time.Second); pid == 0; {
		if raw, err := os.ReadFile(filepath.Join(outDir, "pid")); err == nil {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		}
		if time.Now().After(end) {
			t.Fatalf("the deploy never started\n%s", d.logTail())
		}
		time.Sleep(50 * time.Millisecond)
	}
	d.crash()
	<-done
	if !pf450Alive(pid) {
		t.Fatal("the deploy ended with the station: the restart's kill is not what is under test")
	}

	d2 := d.restarted()
	d2.start()
	for end := time.Now().Add(10 * time.Second); pf450Alive(pid); {
		if time.Now().After(end) {
			t.Fatalf("the interrupted deploy's process %d still runs after the restart", pid)
		}
		time.Sleep(50 * time.Millisecond)
	}
	out, errOut, code := pf450Pf(t, inst, d2, "", "show", "dev")
	if code != 0 || !strings.Contains(out, "last interrupted") || !strings.Contains(out, "not run again by itself") {
		t.Fatalf("show after the restart: exit %d\n%s%s", code, out, errOut)
	}
	if err := os.Remove(filepath.Join(outDir, "token.sha")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	if _, err := os.Stat(filepath.Join(outDir, "token.sha")); err == nil {
		t.Fatal("the interrupted deploy ran again by itself")
	}

	// the lock is free: the next deploy runs (the restarted station reads a fresh config dir: set the values again)
	if err := os.Remove(filepath.Join(outDir, "hold")); err != nil {
		t.Fatal(err)
	}
	setValues(d2)
	out = pf450MustPf(t, inst, d2, "", "deploy", "dev")
	if !strings.Contains(out, ": ok") {
		t.Fatalf("the deploy after the restart:\n%s", out)
	}
}
