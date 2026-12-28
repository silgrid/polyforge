// carries: .polyforge/deploy.sh
package test

// Stubs of docker, sh and curl on PATH: the "server" is a local temp tree. A fake image file has four lines: image ID,
// version, an empty one and layout.
import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const fakeDocker = `#!/bin/sh
S="$FAKE_W/dk-server"; mkdir -p "$S/img"
echo "server docker $*" >> "$FAKE_W/log-docker"
key() { printf '%s' "$1" | tr '/:@' '___'; }
# imgf <ref>: the image's file - by name key, else by ID (line 1 of an
# image file names the ID the real docker accepts in run/tag/inspect).
imgf() {
  k=$(key "$1"); if [ -f "$S/img/$k" ]; then echo "$S/img/$k"; return 0; fi
  for x in "$S/img/"*; do [ -e "$x" ] || continue
    [ "$(sed -n 1p "$x")" = "$1" ] && { echo "$x"; return 0; }
  done
  return 1
}
fmt=""
OVR=""
# ver <image-file> <path> <args...>: the layout's -version answer, or a
# missing-path failure (exit 127) when the image has no such binary.
ver() {
  v=$(sed -n 2p "$1"); [ -n "$OVR" ] && v="$OVR"; lay=$(sed -n 4p "$1"); p="$2"; shift 2
  case "$lay:$p:$*" in
    aihub:/aihub:-version) echo "aihub $v" ;;
    junk:/aihub:*) printf 'Usage of aihub:\n  -data-dir directory\n'; return 2 ;;
    *) echo "exec: \"$p\": stat $p: no such file or directory" >&2; return 127 ;;
  esac
}
case "$1" in
  image)
    shift; [ "$1" = inspect ] || exit 1; shift
    if [ "$1" = "-f" ]; then fmt="$2"; shift 2; fi
    f=$(imgf "$1") || exit 1
    case "$fmt" in '{{.Id}}') sed -n 1p "$f" ;; esac
    exit 0 ;;
  run)
    shift; ep=""; img=""
    while [ $# -gt 0 ]; do case "$1" in --rm) shift ;; --entrypoint) ep="$2"; shift 2 ;; *) img="$1"; shift; break ;; esac; done
    f=$(imgf "$img") || exit 1
    OVR=""; case "$img" in sha256:*) OVR="${FAKE_RUNIMG_VER:-}" ;; esac
    case "$ep" in /aihub) ver "$f" "$ep" "$@"; exit $? ;; git|curl) echo "$ep version 1" ;; esac
    exit 0 ;;
  load) cat > "$S/load.in"
        if [ -n "$FAKE_KILL_LOCK_ON_LOAD" ]; then
          lp=$(cat "$FAKE_W/lockpid"); pkill -KILL -P "$lp"; kill -KILL "$lp"; sleep 0.3
        fi
        # an image archive (a docker-format tar whose
        # manifest.json names the config blob = the image ID, its tags, and a
        # fake.txt "version\nlayout"): registered under each tag and its ID -
        # the config digest, or with FAKE_CONTAINERD_STORE=1 (Docker's
        # containerd image store) the manifest digest index.json names
        if tar -tf "$S/load.in" manifest.json >/dev/null 2>&1; then
          python3 -I -c 'import json, os, sys, tarfile
t = tarfile.open(sys.argv[1]); m = json.load(t.extractfile("manifest.json"))[0]
v, lay = t.extractfile("fake.txt").read().decode().split("\n")[:2]
cid = "sha256:" + m["Config"].split("/")[-1]
if os.environ.get("FAKE_CONTAINERD_STORE"):
    cid = json.load(t.extractfile("index.json"))["manifests"][0]["digest"]
tags = m.get("RepoTags") or [cid]
for tag in tags:
    open(sys.argv[2] + "/" + tag.replace("/", "_").replace(":", "_").replace("@", "_"), "w").write("%s\n%s\n\n%s\n" % (cid, v, lay))
print("Loaded image: " + tags[0])' "$S/load.in" "$S/img"; exit $?
        fi
        exit 1 ;;
  tag) f=$(imgf "$2") || exit 1; cp "$f" "$S/img/$(key "$3")"; exit 0 ;;
  rmi) rm -f "$S/img/$(key "$2")"; exit 0 ;;
  images) for f in "$S/img/"*; do [ -e "$f" ] && basename "$f"; done; exit 0 ;;
  inspect)
    # docker inspect <container> without -f: the whole JSON (the --on-server
    # path reads its compose labels, /data mount and published port there)
    if [ "$2" != -f ]; then [ -f "$S/inspect.json" ] || exit 1; cat "$S/inspect.json"; exit 0; fi
    c="$S/container"; [ -f "$c" ] || exit 1
    bad=false; [ -n "$FAKE_BAD_IMG" ] && [ "$(cat "$c")" = "$FAKE_BAD_IMG" ] && bad=true
    case "$3" in
      '{{.State.Status}}') echo running ;; '{{.State.Running}}') if $bad; then echo false; else echo true; fi ;;
      '{{.Config.Image}}') cat "$c" ;;
      # the image ID the container was created from (the reuse key: a tag
      # name could already point elsewhere)
      '{{.Image}}') sed -n 1p "$S/img/$(key "$(cat "$c")")" ;;
    esac; exit 0 ;;
  exec)
    c="$S/container"; [ -n "$FAKE_BAD_IMG" ] && [ "$(cat "$c")" = "$FAKE_BAD_IMG" ] && exit 1
    shift 2; f="$S/img/$(key "$(cat "$c")")"; ver "$f" "$@"; exit $? ;;
  cp)
    # FAKE_KILL9_ON_CP: the deploy is killed (SIGKILL) while step 2 runs -
    # after the lock is taken, before any backup or service change
    if [ -n "${FAKE_KILL9_ON_CP:-}" ]; then kill -KILL "$(cat "$FAKE_W/deploypid")"; sleep 0.5; exit 1; fi
    # FAKE_ON_CP_SEED=<dir>: a verified backup dir appears while step 2
    # runs - after the plan, before step 5's retention
    [ -z "${FAKE_ON_CP_SEED:-}" ] || { mkdir -p "$FAKE_ON_CP_SEED"; : > "$FAKE_ON_CP_SEED/.verified"; }
    c="$S/container"; f="$S/img/$(key "$(cat "$c")")"; v=$(sed -n 2p "$f"); lay=$(sed -n 4p "$f")
    # the copied binary answers like the path it came from
    case "$lay:${2#*:}" in
      aihub:/aihub) printf '#!/bin/sh\n[ "$*" = "-version" ] && echo "aihub %s"\n' "$v" > "$3" ;;
      *) echo "Error: Could not find the file ${2#*:} in container" >&2; exit 1 ;;
    esac; exit 0 ;;
  logs) [ -n "$FAKE_LOGS_FILE" ] && cat "$FAKE_LOGS_FILE"
        # simulate a TERM signal reaching the deploy script right after the swap
        if [ -n "$FAKE_TERM_ON_LOGS" ]; then kill -TERM "$(cat "$FAKE_W/deploypid")"; sleep 1; fi
        exit 0 ;;
  compose)
    shift; f=""; verb=""
    while [ $# -gt 0 ]; do case "$1" in
      -f) f="$2"; shift 2 ;;
      -p) shift 2 ;;
      config) [ -f "$f" ]; exit $? ;;
      version) exit 0 ;;
      up|stop) verb="$1"; break ;;
      *) shift ;;
    esac; done
    if [ "$verb" = stop ]; then
      # FAKE_BEFORE_STOP_SQL: python source run against the fixture db just
      # before the old service exits - a "live write" after the step-3
      # snapshot (the declared-delta guard measures across the window).
      [ -z "${FAKE_BEFORE_STOP_SQL:-}" ] || python3 -I -c "$FAKE_BEFORE_STOP_SQL" "$FAKE_W/srv/data/aihub/aihub.db" || exit 1
      # the switch window: the old container exits (graceful drain); the
      # service stays DOWN until the next up - recorded for ordering asserts
      printf '%s\n' "$(sed -n 's/^    image: //p' "$f" | head -1)" > "$S/stopped-from"
      exit 0
    fi
    img=$(sed -n 's/^    image: //p' "$f" | head -1)
    [ -n "$FAKE_FAIL_UP_IMG" ] && [ "$img" = "$FAKE_FAIL_UP_IMG" ] && { echo "fake: compose up failed" >&2; exit 1; }
    # FAKE_AFTER_UP_SQL: python source run against the fixture db after the
    # new container starts - a row loss in the post-SQL part of the window
    # (the declared table's post-swap baseline must still catch it).
    [ -z "${FAKE_AFTER_UP_SQL:-}" ] || python3 -I -c "$FAKE_AFTER_UP_SQL" "$FAKE_W/srv/data/aihub/aihub.db" || exit 1
    printf '%s\n' "$img" > "$S/container"; exit 0 ;;
esac
echo "fake docker: unhandled: $*" >&2; exit 99
`

// deploy.sh runs every command of its server through sh -c: this logs each one.
const fakeSh = `#!/bin/sh
[ "$1" = -c ] && [ $# = 2 ] || exec /bin/sh "$@"
cmd="$2"
echo "ssh $cmd" >> "$FAKE_W/log-ssh"
case "$cmd" in flock\ -n*) echo $$ > "$FAKE_W/lockpid" ;; esac
if [ -n "$FAKE_SSH_DROP_AFTER" ]; then
  case "$cmd" in *"$FAKE_SSH_DROP_AFTER"*) /bin/sh -c "$cmd" >/dev/null 2>&1; exit 255 ;; esac
fi
if [ -n "$FAKE_SQLITE_VERSION" ] && [ "$cmd" = "python3 -" ]; then
  case "$(cat)" in *sqlite3.sqlite_version*) echo "$FAKE_SQLITE_VERSION"; exit 0 ;; esac
fi
[ -z "$FAKE_MISSING_TOOL" ] || cmd="command() { [ \"\$2\" = $FAKE_MISSING_TOOL ] && return 1; type \"\$2\" >/dev/null 2>&1; }; $cmd"
exec /bin/sh -c "$cmd"
`

type deployWorld struct {
	t      *testing.T
	w      string
	repo   string
	pkg    string
	script string
	env    []string
}

func wf(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

func (d *deployWorld) release(tags ...string) {
	for _, tag := range tags {
		if d.git("tag", "-l", tag) == "" {
			d.git("tag", tag)
		}
	}
}

func (d *deployWorld) git(args ...string) string {
	d.t.Helper()
	cmd := exec.Command("git", append([]string{"-c", "user.email=deploy@test", "-c", "user.name=deploy"}, args...)...)
	cmd.Dir = d.repo
	out, err := cmd.CombinedOutput()
	if err != nil {
		d.t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func newDeployWorld(t *testing.T, oldVer string) *deployWorld {
	t.Helper()
	for _, tool := range []string{"python3", "rsync", "sha256sum", "flock", "mkfifo", "git"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not available", tool)
		}
	}
	w := t.TempDir()
	d := &deployWorld{t: t, w: w}
	bin := filepath.Join(w, "bin")
	wf(t, filepath.Join(bin, "docker"), fakeDocker, 0o755)
	for _, c := range []string{"ssh", "scp", "gh"} {
		wf(t, filepath.Join(bin, c), noSSH, 0o755)
	}
	wf(t, filepath.Join(bin, "sh"), fakeSh, 0o755)
	wf(t, filepath.Join(bin, "hostname"), "#!/bin/sh\necho fakehost\n", 0o755)
	wf(t, filepath.Join(bin, "curl"), "#!/bin/sh\necho 200\n", 0o755)
	sdk := filepath.Join(w, "dk-server")
	wf(t, filepath.Join(sdk, "img", "aihub-app_aihub"), fmt.Sprintf("sha256:old%s\n%s\n\naihub\n", oldVer, oldVer), 0o644)
	wf(t, filepath.Join(sdk, "container"), "aihub-app_aihub\n", 0o644)
	data := filepath.Join(w, "srv", "data", "aihub")
	if err := os.MkdirAll(filepath.Join(data, "memory"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(data, "git"), 0o755); err != nil {
		t.Fatal(err)
	}
	py := `import sqlite3,sys
c=sqlite3.connect(sys.argv[1])
for t in "work_items memories projects users api_keys machines".split(): c.execute("create table %s(id integer)"%t)
for col in ("content text", "status text"): c.execute("alter table memories add column " + col)
c.commit()`
	if out, err := exec.Command("python3", "-I", "-c", py, filepath.Join(data, "aihub.db")).CombinedOutput(); err != nil {
		t.Fatalf("sqlite fixture: %v\n%s", err, out)
	}
	compose := filepath.Join(w, "srv", "compose", "docker-compose.yml")
	wf(t, compose, "services:\n  aihub:\n    image: polyforge/aihub:"+oldVer+"\n    ports:\n      - \"8080:8080\"\n  other:\n    image: busybox\n", 0o644)
	inspect, _ := json.Marshal([]map[string]any{{
		"Name": "/aihub",
		"Config": map[string]any{"Labels": map[string]string{
			"com.docker.compose.project":              "aihub-app",
			"com.docker.compose.project.config_files": compose,
			"com.docker.compose.project.working_dir":  filepath.Dir(compose),
			"com.docker.compose.service":              "aihub",
		}},
		"Mounts":          []map[string]string{{"Type": "bind", "Source": data, "Destination": "/data"}},
		"NetworkSettings": map[string]any{"Ports": map[string]any{"8080/tcp": []map[string]string{{"HostIp": "0.0.0.0", "HostPort": "8080"}}}},
	}})
	wf(t, filepath.Join(sdk, "inspect.json"), string(inspect), 0o644)
	d.pkg = filepath.Join(w, "pkg")
	d.repo = filepath.Join(w, "deployer")
	for _, f := range []string{".polyforge/deploy.sh", "deploy/Dockerfile"} {
		b, err := os.ReadFile(filepath.Join("..", f))
		if err != nil {
			t.Fatal(err)
		}
		wf(t, filepath.Join(d.repo, f), string(b), 0o755)
	}
	d.git("init", "-q", "-b", "main")
	d.git("add", "-A")
	d.git("commit", "-q", "-m", "deployer")
	d.script = filepath.Join(d.repo, ".polyforge", "deploy.sh")
	d.env = append(os.Environ(), "PATH="+bin+":"+os.Getenv("PATH"), "FAKE_W="+w, "TMPDIR="+w,
		"HOME="+filepath.Join(w, "home"), "WAIT_SECS=4", "POLL_SECS=1", "UP_WAIT_SECS=5")
	return d
}

func (d *deployWorld) setRunningLayout(layout string) {
	f := filepath.Join(d.w, "dk-server", "img", "aihub-app_aihub")
	b, err := os.ReadFile(f)
	if err != nil {
		d.t.Fatal(err)
	}
	lines := strings.Split(string(b), "\n")
	wf(d.t, f, strings.Join(append(lines[:3], layout, ""), "\n"), 0o644)
}

// run upgrades from the deploy package of the version args[0] names: the SQL of its tag's tree, the tags as the
// released versions.
func (d *deployWorld) run(stdin string, args ...string) (string, error) {
	d.t.Helper()
	d.pack(args[0])
	cmd := d.serverCmd(append(args, "--on-server", "--package", d.pkg)...)
	cmd.Stdin = strings.NewReader(stdin)
	var b bytes.Buffer
	cmd.Stdout, cmd.Stderr = &b, &b
	err := cmd.Run()
	return b.String(), err
}

func (d *deployWorld) serverCmd(args ...string) *exec.Cmd {
	cmd := exec.Command("sh", append([]string{"./deploy.sh"}, args...)...)
	cmd.Dir = d.pkg
	cmd.Env = append([]string{}, d.env...)
	return cmd
}

func (d *deployWorld) pack(tag string) {
	d.t.Helper()
	if err := os.RemoveAll(d.pkg); err != nil {
		d.t.Fatal(err)
	}
	b, err := os.ReadFile(d.script)
	if err != nil {
		d.t.Fatal(err)
	}
	wf(d.t, filepath.Join(d.pkg, "deploy.sh"), string(b), 0o755)
	if err := os.MkdirAll(filepath.Join(d.pkg, "sql"), 0o755); err != nil {
		d.t.Fatal(err)
	}
	if d.git("ls-tree", tag, "deploy/sql") != "" {
		d.git("archive", "-o", filepath.Join(d.w, "sql.tar"), tag+":deploy/sql")
		if out, err := exec.Command("tar", "-xf", filepath.Join(d.w, "sql.tar"), "-C", filepath.Join(d.pkg, "sql")).CombinedOutput(); err != nil {
			d.t.Fatalf("tar: %v\n%s", err, out)
		}
	}
	d.packImage(tag)
	wf(d.t, filepath.Join(d.pkg, "released-versions"), d.git("tag", "-l")+"\n", 0o644)
	d.seal()
}

func (d *deployWorld) logOf(name string) string {
	b, _ := os.ReadFile(filepath.Join(d.w, name))
	return string(b)
}

func (d *deployWorld) serverDockerMutations() []string {
	var m []string
	for _, ln := range strings.Split(d.logOf("log-docker"), "\n") {
		if !strings.HasPrefix(ln, "server docker ") {
			continue
		}
		for _, verb := range []string{" load", " tag ", " rmi ", " build "} {
			if strings.Contains(ln, "server docker"+verb) {
				m = append(m, ln)
			}
		}
		if strings.Contains(ln, " up -d") {
			m = append(m, ln)
		}
	}
	return m
}
