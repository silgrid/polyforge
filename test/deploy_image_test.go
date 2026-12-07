// carries: .polyforge/deploy.sh
package test

// Fake-environment tests for .polyforge/deploy.sh's image-pull swap: the
// deployer machine pulls ghcr.io/silgrid/polyforge-aihub:<tag>, verifies the repo
// digest against the release's aihub-image.digest, then ships the image to
// the server with docker save | ssh docker load. Everything external is a
// stub on PATH (gh, docker, ssh, scp, curl, pf): the "server" is a local temp
// tree reached through the ssh stub, the registry is a directory. Nothing
// touches a real host, registry or GitHub.
//
// A fake image file is: line 1 image ID, line 2 version, line 3 repo
// digest, line 4 layout - "aihub" (the image the working tree's
// deploy/Dockerfile builds: /aihub answers `/aihub -version`), "pf" (a
// v0.2.x image: only /pf, so `/aihub -version` finds nothing - deploy.sh
// refuses such a server) or "junk" (/aihub prints only a usage error to
// stdout whose last word is "directory" - nothing readable). Each fake
// docker verb answers only on the paths its image layout really has. An image may also be referenced by its ID (line
// 1 of its image file): run/tag/image inspect resolve a sha256:<id>
// reference by scanning the image files, like the real docker.
// FAKE_RUNIMG_VER overrides the version an ID-referenced image answers in
// `docker run` only - the running container's binary can differ from its
// image (e.g. a docker-cp patched container answers through exec while its
// image says something else), which is exactly the image the rollback
// reuse must refuse.

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const fakeDocker = `#!/bin/sh
# fake docker. FAKE_SIDE=server (set by the ssh stub) or local.
side="${FAKE_SIDE:-local}"
S="$FAKE_W/dk-$side"; mkdir -p "$S/img"
echo "$side docker $*" >> "$FAKE_W/log-docker"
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
  login) cat >/dev/null; echo "docker login $*" >> "$FAKE_W/log-login"; exit 0 ;;
  pull)
    r="$FAKE_W/registry/$(key "$2")"
    [ -f "$r" ] || { echo "manifest unknown" >&2; exit 1; }
    cp "$r" "$S/img/$(key "$2")"; echo "pulled $2"; exit 0 ;;
  image)
    shift; [ "$1" = inspect ] || exit 1; shift
    if [ "$1" = "-f" ]; then fmt="$2"; shift 2; fi
    f=$(imgf "$1") || exit 1
    id=$(sed -n 1p "$f"); dg=$(sed -n 3p "$f")
    case "$fmt" in
      '{{.Id}}') echo "$id" ;;
      '{{range .RepoDigests}}{{println .}}{{end}}') [ -n "$dg" ] && echo "$dg" ;;
      '{{.RepoDigests}}') echo "[$dg]" ;;
      '{{.Size}}') echo "${FAKE_IMAGE_SIZE:-1000}" ;;
    esac
    exit 0 ;;
  run)
    shift; ep=""; img=""
    while [ $# -gt 0 ]; do case "$1" in --rm) shift ;; --entrypoint) ep="$2"; shift 2 ;; *) img="$1"; shift; break ;; esac; done
    f=$(imgf "$img") || exit 1
    OVR=""; case "$img" in sha256:*) OVR="${FAKE_RUNIMG_VER:-}" ;; esac
    case "$ep" in /aihub) ver "$f" "$ep" "$@"; exit $? ;; git|curl) echo "$ep version 1" ;; esac
    exit 0 ;;
  save) shift; [ "$1" = -o ] && { cp "$S/img/$(key "$3")" "$2.body"; { echo "$3"; cat "$2.body"; } > "$2"; rm -f "$2.body"; }; exit 0 ;;
  load) cat > "$S/load.in"
        # an image archive (the --package path: a docker-format tar whose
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
        ref=$(sed -n 1p "$S/load.in")
        # simulate the lock ssh session dying while this image is being loaded
        if [ -n "$FAKE_KILL_LOCK_ON_LOAD" ] && [ "$ref" = "$FAKE_KILL_LOCK_ON_LOAD" ]; then
          lp=$(cat "$FAKE_W/lockpid"); pkill -KILL -P "$lp"; kill -KILL "$lp"; sleep 0.3
        fi
        sed 1d "$S/load.in" > "$S/img/$(key "$ref")"; echo "Loaded image: $ref"; exit 0 ;;
  tag) f=$(imgf "$2") || exit 1; cp "$f" "$S/img/$(key "$3")"; exit 0 ;;
  rmi) rm -f "$S/img/$(key "$2")"; exit 0 ;;
  images) for f in "$S/img/"*; do [ -e "$f" ] && basename "$f"; done; exit 0 ;;
  inspect)
    # docker inspect <container> without -f: the whole JSON (the --on-server
    # path reads its compose labels, /data mount and published port there)
    if [ "$2" != -f ]; then [ -f "$S/inspect.json" ] || exit 1; cat "$S/inspect.json"; exit 0; fi
    # the HTTPS front (aihub-https): running while $S/https-running exists
    if [ "$4" = aihub-https ]; then [ -f "$S/https-running" ] || exit 1; echo true; exit 0; fi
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
    for last; do :; done
    if [ "$last" = aihub-https ]; then : > "$S/https-running"; exit 0; fi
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

const fakeSSH = `#!/bin/sh
# -l <user>: rsync's remote shell for a user@host source (polyforge#76's
# deploy configurations name root@<host>) - the login name is irrelevant here
while [ $# -gt 0 ]; do case "$1" in -o|-l) shift 2 ;; *) break ;; esac; done
# ssh -G <host>: the local alias resolution deploy.sh's target check uses
# (never a network call, so not logged; log-ssh holds network calls only).
# FAKE_SSH_G_HOSTNAME overrides what the alias resolves to.
case "$1" in -G) echo "hostname ${FAKE_SSH_G_HOSTNAME:-$2}"; exit 0 ;; esac
# polyforge#76: a second fake host (fakehost2) reaches its own world
# (FAKE_W2), so one deployer faces two deploy targets; every other host
# keeps FAKE_W. ssh -G above never dispatches: it resolves locally.
case "$1" in
  *fakehost2) [ -n "${FAKE_W2:-}" ] && FAKE_W="$FAKE_W2" ;;
esac
# FAKE_SSH_DENY: the host refuses non-interactive auth (#283).
[ -n "$FAKE_SSH_DENY" ] && { echo "$1: Permission denied (publickey)." >&2; exit 255; }
shift   # host
export FAKE_SIDE=server
echo "ssh $*" >> "$FAKE_W/log-ssh"
# Unlike a real remote host this fake shares the deployer's filesystem. Refuse
# any argument under the deployer's mktemp work dir ($WORK, pf-deploy.*), so a
# remote program handed a deployer-local path fails here as it would in
# production instead of quietly reading the deployer's copy.
for a in "$@"; do
  case "$a" in
    */pf-deploy.*/*) echo "sh: cannot open $a: No such file or directory" >&2; exit 1 ;;
  esac
done
case "$*" in flock\ -n*) echo $$ > "$FAKE_W/lockpid" ;; esac
# FAKE_SSH_DROP_AFTER=<substring>: the matching remote command RUNS, then the
# connection "drops" (exit 255) - a commit that landed but was never confirmed.
if [ -n "$FAKE_SSH_DROP_AFTER" ]; then
  case "$*" in *"$FAKE_SSH_DROP_AFTER"*)
    sh -c "$*" >/dev/null 2>&1
    echo "Connection to fakehost closed by remote host." >&2; exit 255 ;;
  esac
fi
# The HTTPS preflight's throwaway listener (deploy.sh's PYLISTEN, marked
# polyforge-deploy-probe-listener) binds 80 and 443, which a test cannot:
# it is answered here - LISTENING, or BUSY <port> with FAKE_PORT_BUSY - and
# fakeCurl serves the probe from the dir it would have served.
if [ "$1" = python3 ] && [ "$2" = - ]; then
  prog="$(cat)"
  case "$prog" in *polyforge-deploy-probe-listener*)
    echo "probe listener $3" >> "$FAKE_W/log-listener"
    if [ -n "$FAKE_PORT_BUSY" ]; then echo "BUSY $FAKE_PORT_BUSY"; exit 3; fi
    echo LISTENING; exit 0 ;;
  esac
  # FAKE_SQLITE_VERSION: fake the server python3's linked sqlite3 library
  # version (the deploy's >= 3.35 preflight gate). Only the gate's program is
  # intercepted; every other python3 program runs for real (the SQL really
  # executes against the local sqlite fixture).
  if [ -n "$FAKE_SQLITE_VERSION" ]; then
    case "$prog" in *sqlite3.sqlite_version*) echo "$FAKE_SQLITE_VERSION"; exit 0 ;; esac
  fi
  printf '%s\n' "$prog" | sh -c "$*"
  exit $?
fi
if [ -n "$FAKE_MISSING_TOOL" ]; then
  exec sh -c "command() { [ \"\$2\" = $FAKE_MISSING_TOOL ] && return 1; type \"\$2\" >/dev/null 2>&1; }; $*"
fi
exec sh -c "$*"
`

const fakeSCP = `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in -o) shift 2 ;; *) break ;; esac; done
for last; do :; done
dst="${last#*:}"; n=$#; i=0; srcs=""
for a; do i=$((i+1)); [ $i -lt $n ] && srcs="$srcs $a"; done
echo "scp$srcs -> $dst" >> "$FAKE_W/log-ssh"
cp $srcs "$dst"
`

const fakeGH = `#!/bin/sh
echo "gh $*" >> "$FAKE_W/log-gh"
case "$1 $2" in
  "release download")
    tag="$3"; shift 3; dir=""; pats=""
    while [ $# -gt 0 ]; do case "$1" in -R) shift 2 ;; -D) dir="$2"; shift 2 ;; -p) pats="$pats $2"; shift 2 ;; *) shift ;; esac; done
    [ -d "$FAKE_W/ghrel/$tag" ] || { echo "release not found" >&2; exit 1; }
    for p in $pats; do [ -f "$FAKE_W/ghrel/$tag/$p" ] && cp "$FAKE_W/ghrel/$tag/$p" "$dir/$p"; done; exit 0 ;;
  "release view")
    [ -d "$FAKE_W/ghrel/$3" ] || { echo "release not found" >&2; exit 1; }
    ls "$FAKE_W/ghrel/$3"; exit 0 ;;
  "auth token") echo faketoken; exit 0 ;;
  "auth status") [ -z "$FAKE_GH_LOGGED_OUT" ] || { echo "You are not logged into any GitHub hosts." >&2; exit 1; }; exit 0 ;;
  "api user") echo fakeuser; exit 0 ;;
esac
echo "fake gh: unhandled: $*" >&2; exit 99
`

// fakeCurl answers 200 to every call, except the HTTPS preflight's probes
// (a URL under /.well-known/polyforge-deploy-probe/): those answer as
// FAKE_PROBE says - ok (the nonce the server's probe dir holds, from
// 203.0.113.7), noresolve (exit 6), refused80 / refused443 (exit 7 for that
// port), other (another machine's page, from 198.51.100.77) or tls (exit 60
// over https).
const fakeCurl = `#!/bin/sh
for url; do :; done
case "$url" in */.well-known/polyforge-deploy-probe/*) ;; *) echo 200; exit 0 ;; esac
echo "curl $url" >> "$FAKE_W/log-probe"
case "$FAKE_PROBE:$url" in
  noresolve:*) echo "curl: (6) Could not resolve host" >&2; exit 6 ;;
  refused80:http://*/.well-known/*) case "$url" in http://*:443/*) ;; *) echo "curl: (7) Failed to connect" >&2; exit 7 ;; esac ;;
  refused443:https://*|refused443:http://*:443/*) echo "curl: (7) Failed to connect" >&2; exit 7 ;;
  tls:https://*) echo "curl: (60) SSL certificate problem: unable to get local issuer certificate" >&2; exit 60 ;;
  other:*) printf '<html>another site</html>\n200 198.51.100.77'; exit 0 ;;
esac
n="${url##*/}"
f="$FAKE_W/srv/compose/deploy-probe/$n"
if [ -f "$f" ]; then cat "$f"; printf '\n200 203.0.113.7'; else printf '\n404 203.0.113.7'; fi
`

// fakePF stands for the deployer machine's pf (step 7's `pf queue --limit 1`
// post-deploy check), so a pf installed on the machine running the tests is
// never reached: it logs its args to log-pf and answers `queue --limit 1`
// with one line, exit 0; any other call fails (exit 2).
const fakePF = `#!/bin/sh
echo "local pf $*" >> "$FAKE_W/log-pf"
[ "$*" = "queue --limit 1" ] && { echo "fake pf: queue ok"; exit 0; }
echo "fake pf: unhandled: $*" >&2; exit 2
`

type deployWorld struct {
	t      *testing.T
	w      string
	path   string
	repo   string // the deployer's throwaway git repo: the real deploy.sh + deploy/Dockerfile; release() tags it
	script string // the deploy.sh under test (inside repo)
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

// release lays one fake GitHub release (+ optional GHCR image) into the world.
// digestInRelease is what aihub-image.digest says; registryDigest is what the
// registry's image really carries (differ to simulate tampering). Its image
// has the working tree's layout (/aihub); its payload asset (a pi-web
// tarball) is one the deployer never downloads.
func (d *deployWorld) release(tag string, withImage bool, digestInRelease, registryDigest string) {
	t := d.t
	rel := filepath.Join(d.w, "ghrel", tag)
	payload, layout := "silgrid-pi-web-"+tag+".tgz", "aihub"
	wf(t, filepath.Join(rel, payload), "payload-"+payload+"\n", 0o644)
	files := []string{payload}
	if withImage {
		wf(t, filepath.Join(rel, "aihub-image.digest"), digestInRelease+"\n", 0o644)
		files = append(files, "aihub-image.digest")
		wf(t, filepath.Join(d.w, "registry", "ghcr.io_silgrid_polyforge-aihub_"+tag),
			fmt.Sprintf("sha256:id%s\n%s\n%s\n%s\n", tag, tag, repoDigestOf(registryDigest), layout), 0o644)
	}
	cmd := exec.Command("sha256sum", files...)
	cmd.Dir = rel
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	wf(t, filepath.Join(rel, "SHA256SUMS"), string(out), 0o644)
	// a published release is a git tag the deployer has fetched (deploy.sh
	// refuses a target tag missing from the local repo)
	if d.git("tag", "-l", tag) == "" {
		d.git("tag", tag)
	}
}

// git runs one git command in the deployer repo and returns its trimmed output.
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
	wf(t, filepath.Join(bin, "ssh"), fakeSSH, 0o755)
	wf(t, filepath.Join(bin, "scp"), fakeSCP, 0o755)
	wf(t, filepath.Join(bin, "gh"), fakeGH, 0o755)
	wf(t, filepath.Join(bin, "curl"), fakeCurl, 0o755)
	wf(t, filepath.Join(bin, "pf"), fakePF, 0o755)
	// the "server": running container on the old image, a compose file, a
	// real sqlite db. The running image has the working tree's layout (only
	// /aihub; setRunningLayout switches it - "pf" is a v0.2.x server).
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
c.commit()`
	if out, err := exec.Command("python3", "-I", "-c", py, filepath.Join(data, "aihub.db")).CombinedOutput(); err != nil {
		t.Fatalf("sqlite fixture: %v\n%s", err, out)
	}
	compose := filepath.Join(w, "srv", "compose", "docker-compose.yml")
	wf(t, compose, "services:\n  aihub:\n    image: polyforge/aihub:"+oldVer+"\n    ports:\n      - \"8080:8080\"\n  other:\n    image: busybox\n", 0o644)
	// the running container's own record of its compose file (both deploy
	// modes lock the .deploy.lock beside it)
	wf(t, filepath.Join(sdk, "inspect.json"), `[{"Config":{"Labels":{"com.docker.compose.project.config_files":"`+compose+`"}}}]`, 0o644)
	d.path = bin + ":" + os.Getenv("PATH")
	// the deployer machine: a throwaway git repo holding the real deploy.sh
	// and deploy/Dockerfile, so the local-tag lookups are hermetic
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
	// the step env's Cell facts never leak from the test process into a
	// deploy world (polyforge#75): a case sets them itself when it means
	// them, and the manual path stays hermetic
	d.env = append(withoutEnv(os.Environ(), "PF_CELL", "PF_CELL_SERVER", "PF_DEPLOY_ENV"),
		"PATH="+d.path, "FAKE_W="+w, "TMPDIR="+w,
		"HOME="+filepath.Join(w, "home"), "DOCKER_CONFIG="+filepath.Join(w, "home", ".docker"),
		"AIHUB_HOST=fakehost", "AIHUB_DATA="+data,
		"BACKUP_ROOT="+filepath.Join(w, "backups"), "DEPLOY_LOCK_FILE="+filepath.Join(w, "srv", "compose", ".deploy.lock"), "COMPOSE_FILE="+compose,
		"COMPOSE_PROJECT=aihub-app",
		// the deployer repo has no origin: state which GitHub repo it stands
		// for (deploy.sh refuses a GH_REPO it cannot match)
		"DEPLOY_REMOTE_IS=silgrid/polyforge",
		"WAIT_SECS=4", "POLL_SECS=1", "UP_WAIT_SECS=5")
	return d
}

// setRunningLayout rewrites the running container's image layout ("aihub",
// "pf" or "junk"; see the file header), keeping its ID and version.
func (d *deployWorld) setRunningLayout(layout string) {
	f := filepath.Join(d.w, "dk-server", "img", "aihub-app_aihub")
	b, err := os.ReadFile(f)
	if err != nil {
		d.t.Fatal(err)
	}
	lines := strings.Split(string(b), "\n")
	wf(d.t, f, strings.Join(append(lines[:3], layout, ""), "\n"), 0o644)
}

func (d *deployWorld) run(stdin string, args ...string) (string, error) {
	cmd := exec.Command("sh", append([]string{d.script}, args...)...)
	cmd.Env = d.env
	cmd.Stdin = strings.NewReader(stdin)
	var b bytes.Buffer
	cmd.Stdout, cmd.Stderr = &b, &b
	err := cmd.Run()
	return b.String(), err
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

// The release digest files hold the canonical bare "sha256:<64 hex>" (the
// format release.sh writes); the fake registry reports it as
// "ghcr.io/silgrid/polyforge-aihub@<digest>" (imageRepoDigest, shared with
// release_script_test.go).
const digOld = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
const digNew = "sha256:2222222222222222222222222222222222222222222222222222222222222222"

func repoDigestOf(d string) string {
	if d == "" {
		return ""
	}
	return imageRepoDigest(d)
}

// TestReleaseDeployImagePullSwap: a deploy pulls, verifies and ships the
// new image; every probe - the running container, the saved binary, the
// rollback and the new image - is `/aihub -version`.
func TestReleaseDeployImagePullSwap(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld) // rollback target has a GHCR image too
	d.release("v2.3.0", true, digNew, digNew)
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err != nil {
		t.Fatalf("deploy failed: %v\n%s", err, out)
	}
	for _, want := range []string{
		"digest " + digNew + " verified", "rollback image: v2.2.1 has a GHCR image",
		"image polyforge/aihub:v2.3.0 shipped", "container image: polyforge/aihub:v2.3.0",
		"container running, version v2.3.0", "downtime:", "deployed=v2.3.0 previous=v2.2.1",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if strings.Contains(out, "docker build") && strings.Contains(d.logOf("log-docker"), "server docker build") {
		t.Errorf("server must not build any image on the GHCR path:\n%s", d.logOf("log-docker"))
	}
	dl := d.logOf("log-docker")
	// order: local pull -> server load -> server tag -> compose up
	iPull := strings.Index(dl, "local docker pull ghcr.io/silgrid/polyforge-aihub:v2.3.0")
	iLoad := strings.Index(dl, "server docker load")
	iTag := strings.Index(dl, "server docker tag ghcr.io/silgrid/polyforge-aihub:v2.3.0 polyforge/aihub:v2.3.0")
	iUp := strings.Index(dl, " up -d --no-deps aihub")
	if !(iPull >= 0 && iPull < iLoad && iLoad < iTag && iTag < iUp) {
		t.Errorf("wrong order pull=%d load=%d tag=%d up=%d\n%s", iPull, iLoad, iTag, iUp, dl)
	}
	if !strings.Contains(d.logOf("log-login"), "ghcr.io") {
		t.Errorf("expected a docker login to ghcr.io from the deployer")
	}
	if strings.Contains(d.logOf("log-ssh"), "docker login") || strings.Contains(dl, "server docker login") || strings.Contains(dl, "server docker pull") {
		t.Errorf("the server must hold no credentials / never pull:\n%s", dl)
	}
	cf, _ := os.ReadFile(filepath.Join(d.w, "srv", "compose", "docker-compose.yml"))
	if !strings.Contains(string(cf), "image: polyforge/aihub:v2.3.0") || !strings.Contains(string(cf), "image: busybox") {
		t.Errorf("compose not swapped correctly:\n%s", cf)
	}
	if _, err := os.Stat(filepath.Join(d.w, "dk-server", "img", "polyforge_aihub_v2.2.1")); err != nil {
		t.Errorf("rollback image polyforge/aihub:v2.2.1 missing on the server: %v", err)
	}
	for _, want := range []string{
		"server docker exec aihub /aihub -version",
		"server docker cp aihub:/aihub ",
		"local docker run --rm --entrypoint /aihub ghcr.io/silgrid/polyforge-aihub:v2.2.1 -version",
		"local docker run --rm --entrypoint /aihub ghcr.io/silgrid/polyforge-aihub:v2.3.0 -version",
		"server docker run --rm --entrypoint /aihub polyforge/aihub:v2.3.0 -version",
	} {
		if !strings.Contains(dl, want) {
			t.Errorf("docker log lacks %q\n%s", want, dl)
		}
	}
	if probesPF(dl) {
		t.Errorf("deploy.sh probes only /aihub, never the v0.2.x /pf:\n%s", dl)
	}
	for _, want := range []string{
		"version v2.2.1 (/aihub -version) -> v2.3.0", "-version = v2.2.1", "-version = v2.3.0",
		"docker exec aihub /aihub -version   # must print v2.2.1",
		"hosts: nothing to run - a host's own AIHub and pf change only through its Bundle upgrade",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	// the deployer downloads the digest file and SHA256SUMS only - never a
	// payload asset
	for _, ln := range strings.Split(strings.TrimSpace(d.logOf("log-gh")), "\n") {
		if strings.HasPrefix(ln, "gh release download ") && !strings.HasSuffix(ln, "-p aihub-image.digest -p SHA256SUMS") {
			t.Errorf("deploy must download exactly aihub-image.digest and SHA256SUMS: %q", ln)
		}
	}
	if strings.Contains(out, "tools/install.sh") {
		t.Errorf("a host is never told to re-run an installer:\n%s", out)
	}
}

// TestReleaseDeployRefusesV02xRunningServer: a running v0.2.x AIHub (its
// image has only /pf) answers no `/aihub -version` - step 0 refuses, names
// the way (a v0.3.0-dev.31 checkout's deploy.sh first) and changes nothing.
func TestReleaseDeployRefusesV02xRunningServer(t *testing.T) {
	d := newDeployWorld(t, "v0.2.4")
	d.setRunningLayout("pf")
	d.release("v0.2.4", true, digOld, digOld)
	d.release("v0.3.0", true, digNew, digNew)
	out, err := d.run("", "v0.3.0", "--confirm", "v0.3.0")
	if exitCode(err) != 1 {
		t.Fatalf("a running v0.2.x AIHub must be refused (exit 1), got %v\n%s", err, out)
	}
	for _, want := range []string{
		"FAILED at step 0",
		"could not read the running version",
		"upgrade it with a v0.3.0-dev.31 checkout's deploy.sh first",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q\n%s", want, out)
		}
	}
	if dl := d.logOf("log-docker"); probesPF(dl) {
		t.Errorf("deploy.sh never probes /pf:\n%s", dl)
	}
	d.assertNothingMutated("v0.2.4")
}

func TestReleaseDeployDigestMismatchStopsBeforeServerChange(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digOld) // registry image carries a different digest
	out, err := d.run("", "v2.3.0", "--confirm", "v2.3.0")
	if err == nil {
		t.Fatalf("deploy must fail on a digest mismatch\n%s", out)
	}
	if !strings.Contains(out, "FAILED at step 0") || !strings.Contains(out, "refusing") {
		t.Errorf("expected a step-0 refusal\n%s", out)
	}
	if m := d.serverDockerMutations(); len(m) != 0 {
		t.Errorf("server was changed: %v", m)
	}
	cf, _ := os.ReadFile(filepath.Join(d.w, "srv", "compose", "docker-compose.yml"))
	if !strings.Contains(string(cf), "image: polyforge/aihub:v2.2.1") {
		t.Errorf("compose file changed:\n%s", cf)
	}
}

func TestReleaseDeployNoImageAssetFailsAtPreflight(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", false, "", "")
	out, err := d.run("", "v2.3.0", "--dry-run")
	if err == nil || !strings.Contains(out, "has no asset aihub-image.digest") {
		t.Fatalf("expected a clean preflight failure, err=%v\n%s", err, out)
	}
	if m := d.serverDockerMutations(); len(m) != 0 {
		t.Errorf("server was changed: %v", m)
	}
}

func TestReleaseDeployDryRunIsReadOnly(t *testing.T) {
	d := newDeployWorld(t, "v2.2.1")
	d.release("v2.2.1", true, digOld, digOld)
	d.release("v2.3.0", true, digNew, digNew)
	out, err := d.run("", "v2.3.0", "--dry-run")
	if err != nil {
		t.Fatalf("dry-run failed: %v\n%s", err, out)
	}
	if !strings.Contains(out, "dry-run: steps 0-1 ran read-only") {
		t.Errorf("no dry-run marker\n%s", out)
	}
	if m := d.serverDockerMutations(); len(m) != 0 {
		t.Errorf("dry-run changed the server: %v", m)
	}
}

// CROSS-SCRIPT CONTRACT: the aihub-image.digest that release.sh really produced
// (the release fake run) passes deploy.sh's preflight (stubbed registry /
// server). Both scripts share relFakeDigest + imageRepoDigest.
func TestReleaseScriptDigestFileFeedsDeployPreflight(t *testing.T) {
	rw := newRelWorld(t, []string{"v1.2.0"}, nil)
	if out, err := rw.runPinned(nil); err != nil {
		t.Fatalf("release failed: %v\n%s", err, out)
	}
	produced := filepath.Join(rw.fakeRel, "v1.2.1")
	if b, _ := os.ReadFile(filepath.Join(produced, "aihub-image.digest")); strings.TrimSpace(string(b)) != relFakeDigest {
		t.Fatalf("release.sh wrote %q, want the canonical %q", b, relFakeDigest)
	}
	d := newDeployWorld(t, "v1.2.0")
	d.release("v1.2.0", true, digOld, digOld)
	for _, f := range []string{"aihub-image.digest", "SHA256SUMS"} {
		b, err := os.ReadFile(filepath.Join(produced, f))
		if err != nil {
			t.Fatal(err)
		}
		wf(t, filepath.Join(d.w, "ghrel", "v1.2.1", f), string(b), 0o644)
	}
	// the registry's image carries the repo digest the release's push
	// produced, and the working tree's layout (only /aihub)
	wf(t, filepath.Join(d.w, "registry", "ghcr.io_silgrid_polyforge-aihub_v1.2.1"),
		fmt.Sprintf("sha256:idv1.2.1\nv1.2.1\n%s\naihub\n", imageRepoDigest(relFakeDigest)), 0o644)
	d.git("tag", "v1.2.1") // the deployer has fetched the release's tag
	out, err := d.run("", "v1.2.1", "--dry-run")
	if err != nil {
		t.Fatalf("deploy preflight rejected release.sh's own digest file: %v\n%s", err, out)
	}
	if !strings.Contains(out, "digest "+relFakeDigest+" verified") {
		t.Errorf("digest not verified\n%s", out)
	}
}

func TestDeployRejectsNonCanonicalDigestFile(t *testing.T) {
	for name, content := range map[string]string{
		"repo@digest form": imageRepoDigest(digNew),
		"short hex":        "sha256:2222",
		"upper hex":        "sha256:" + strings.Repeat("A", 64),
	} {
		t.Run(name, func(t *testing.T) {
			d := newDeployWorld(t, "v2.2.1")
			d.release("v2.2.1", true, digOld, digOld)
			d.release("v2.3.0", true, content, digNew)
			out, err := d.run("", "v2.3.0", "--dry-run")
			if err == nil || !strings.Contains(out, "is not sha256:<64 hex>") {
				t.Fatalf("expected a canonical-format refusal: %v\n%s", err, out)
			}
			if m := d.serverDockerMutations(); len(m) != 0 {
				t.Errorf("server was changed: %v", m)
			}
		})
	}
}

// probesPF reports whether a docker log shows a v0.2.x /pf probe or copy
// (the deploy's mktemp work dir, pf-deploy.*, is no such path).
func probesPF(dockerLog string) bool {
	for _, p := range []string{"/pf aihub", "--entrypoint /pf ", "aihub:/pf "} {
		if strings.Contains(dockerLog, p) {
			return true
		}
	}
	return false
}
