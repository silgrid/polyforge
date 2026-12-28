// carries: .polyforge/release.sh, docs/reference/release.md, test/release_script_test.go

package test

// A local bare repo stands in for origin; git, docker, gh and npm are stubs first on PATH that append to a call log. Nothing
// here touches the network, docker or a real remote.

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

// The digest file is a contract between two scripts: release.sh writes the bare "sha256:<64 hex>" and deploy.sh reads it
// (deploy_image_test.go uses the same fixture).
const relFakeDigest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func imageRepoDigest(digest string) string { return "ghcr.io/silgrid/polyforge-aihub@" + digest }

type relWorld struct {
	t       *testing.T
	root    string
	origin  string
	work    string
	bin     string
	log     string
	fakeRel string
	script  string
}

func relWrite(t *testing.T, path, body string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
}

// relManifest is release-manifest.json as release.sh's manifest_of writes it.
func relManifest(tag, commit, sums string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "{\n  \"tag\": \"%s\",\n  \"commit\": \"%s\",\n", tag, commit)
	b.WriteString("  \"order\": \"the aihub image is published with this tag\",\n")
	b.WriteString("  \"artifacts\": [\n")
	var rows []string
	for _, l := range strings.Split(strings.TrimSpace(sums), "\n") {
		if f := strings.Fields(l); len(f) == 2 {
			rows = append(rows, fmt.Sprintf("    {\"name\": \"%s\", \"sha256\": \"%s\"}", strings.TrimPrefix(f[1], "*"), f[0]))
		}
	}
	b.WriteString(strings.Join(rows, ",\n") + "\n  ]\n}\n")
	return b.String()
}

// The fake world's test-gate definition, read by the real tools/gate-id and tools/green-tag.
const (
	relGateConf       = "stack=none\nfast_gate=echo gate-fast\nfull_command=echo gate-full\n"
	relGateDockerfile = "FROM gate-image\n"
)

func relGateTree(t *testing.T, dir string) {
	t.Helper()
	relWrite(t, filepath.Join(dir, ".polyforge", "verify-scope.conf"), relGateConf, 0o644)
	relWrite(t, filepath.Join(dir, ".polyforge", "Dockerfile.verify"), relGateDockerfile, 0o644)
	for _, tool := range []string{"tools/gate-id", "tools/green-tag", "tools/gate/lib/audit.mjs", "tools/audit-deps"} {
		raw, err := os.ReadFile(filepath.Join("..", filepath.FromSlash(tool)))
		if err != nil {
			t.Fatal(err)
		}
		relWrite(t, filepath.Join(dir, filepath.FromSlash(tool)), string(raw), 0o755)
	}

}

// The files the release's contract check reads. An empty pending list has no line starting with a level-two heading.
const (
	relLaneFormat           = "packages/contract/src/lane.ts"
	relContractPending      = "packages/contract/lane-pending.md"
	relContractPendingEmpty = "# Incompatible workflow-contract changes awaiting the next version bump\n\n" +
		"Register an incompatible change below, one level-two heading per change.\n"
)

func relLaneFormatAt(version int) string {
	return fmt.Sprintf("export const LANE_FORMAT = %d;\n", version)
}

func relGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	c := exec.Command("git", args...)
	c.Dir = dir
	c.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@e", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@e")
	out, err := c.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v in %s: %v\n%s", args, dir, err, out)
	}
	return strings.TrimSpace(string(out))
}

// newRelWorld builds origin and a clone of its main; originTags are pushed, localTags stay in the clone.
func newRelWorld(t *testing.T, originTags, localTags []string) *relWorld {
	t.Helper()
	realGit, err := exec.LookPath("git")
	if err != nil {
		t.Skip("git not installed")
	}
	script, err := filepath.Abs(filepath.Join("..", ".polyforge", "release.sh"))
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	w := &relWorld{t: t, root: root, origin: filepath.Join(root, "origin.git"), work: filepath.Join(root, "work"),
		bin: filepath.Join(root, "bin"), log: filepath.Join(root, "calls.log"), fakeRel: filepath.Join(root, "fakegh"), script: script}
	relGit(t, root, "init", "-q", "--bare", "-b", "main", w.origin)
	relGit(t, root, "clone", "-q", w.origin, w.work)
	relGit(t, w.work, "checkout", "-q", "-b", "main")
	relWrite(t, filepath.Join(w.work, "deploy", "Dockerfile"), "FROM scratch\n", 0o644)
	relWrite(t, filepath.Join(w.work, "README"), "x\n", 0o644)
	// As in the real repo, build output never dirties the worktree, so a resumed run starts from a clean tree.
	relWrite(t, filepath.Join(w.work, ".gitignore"), "/artifacts/release-*/\n", 0o644)
	// The release reads the gate's definition and tools from the commit it releases.
	relGateTree(t, w.work)
	// Fixed files, not the real ones: a real pending entry would turn every release test red.
	relWrite(t, filepath.Join(w.work, filepath.FromSlash(relLaneFormat)), relLaneFormatAt(1), 0o644)
	relWrite(t, filepath.Join(w.work, filepath.FromSlash(relContractPending)), relContractPendingEmpty, 0o644)
	relGit(t, w.work, "add", "-A")
	relGit(t, w.work, "commit", "-q", "-m", "first")
	for _, tg := range originTags {
		relGit(t, w.work, "tag", "-a", "-m", tg, tg)
	}
	relGit(t, w.work, "push", "-q", "origin", "main")
	if len(originTags) > 0 {
		relGit(t, w.work, "push", "-q", "origin", "--tags")
	}
	// Landed through a fake merged PR, so that a log range exists.
	w.landPR("second", "second change")
	for _, tg := range localTags {
		relGit(t, w.work, "tag", "-a", "-m", tg, tg)
	}
	relWrite(t, w.log, "", 0o644)

	relWrite(t, filepath.Join(w.bin, "git"), fmt.Sprintf(`#!/bin/sh
case "$1" in push) echo "git $*" >> "$CALLLOG" ;; esac
if [ "$1" = ls-remote ] && [ -n "$FAKE_LSREMOTE_FAIL" ]; then echo "fatal: unable to access" >&2; exit 128; fi
exec %s "$@"
`, realGit), 0o755)
	relWrite(t, filepath.Join(w.bin, "docker"), `#!/bin/sh
registry_has() {
  _t=${1##*:}
  case "$1" in
    "$_ah":*)
      [ -e "$CALLLOG.pushed" ] && return 0
      case " $FAKE_REGISTRY_HAS " in *" $_t "*) return 0 ;; esac
      git --git-dir="$FAKE_ORIGIN" rev-parse -q --verify "refs/tags/$_t" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}
_ah="${RELEASE_IMAGE:-ghcr.io/silgrid/polyforge-aihub}"
# registry_read_gate <ref>: the not-found knobs - FAKE_REGISTRY_MISSING
# ("not found" until this world pushed the image) and
# FAKE_REGISTRY_APPEARS_ON (another run pushes meanwhile).
registry_read_gate() {
  case "$1" in
    "$_ah":*) [ -n "$FAKE_REGISTRY_MISSING" ] && [ ! -e "$CALLLOG.pushed" ] && { echo "ERROR: $1: not found" >&2; exit 1; } ;;
  esac
  [ -n "$FAKE_REGISTRY_APPEARS_ON" ] && [ ! -e "$FAKE_REGISTRY_APPEARS_ON" ] && { echo "ERROR: $1: not found" >&2; exit 1; }
}
case "$1" in
  # The test gate's container (; gate.py's docker client):
  # the image built from stdin (no context), a container whose commands
  # with a --workdir run here, in that directory, with only the image's
  # PATH and the given environment (TMPDIR mapped under the world); an exec
  # without --workdir (the keep-alive wait, the reap) never runs here - the
  # reap would kill this machine's processes - except the command probe.
  version) [ -n "$FAKE_DOCKER_DOWN" ] && { echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock" >&2; exit 1; }
    echo 29.0 ;;
  image) case "$2" in
      ls) [ -e "$CALLLOG.gateimage" ] && echo sha256:gate ;;
      inspect) echo '["PATH=/usr/bin:/bin","IMAGE_ONLY=from-image"]' ;;
    esac ;;
  run) echo "docker run $*" >> "$CALLLOG"; echo gatecid ;;
  rm) echo "docker rm $*" >> "$CALLLOG" ;;
  exec) shift; wd=""; envf=$(mktemp)
    while [ $# -gt 0 ]; do case "$1" in
      --workdir) wd=$2; shift 2 ;;
      --env) printf '%s\n' "$2" >> "$envf"; shift 2 ;;
      *) break ;;
    esac; done
    shift   # the container id
    if [ -z "$wd" ]; then
      rm -f "$envf"
      case "$*" in *pf-probe:*) exec "$@" ;; esac
      exit 0
    fi
    echo "docker exec $*" >> "$CALLLOG"
    mkdir -p "$CALLLOG.gatetmp" "$CALLLOG.gatehome"
    while IFS= read -r kv; do
      case "$kv" in TMPDIR=*) kv="TMPDIR=$CALLLOG.gatetmp/t" ;; esac
      set -- "$kv" "$@"
    done < "$envf"
    rm -f "$envf"
    cd "$wd" || exit 125
    exec env -i PATH=/usr/bin:/bin HOME="$CALLLOG.gatehome" IMAGE_ONLY=from-image "$@" ;;
  build)
    for last; do :; done
    if [ "$last" = - ]; then
      cat > "$CALLLOG.gatedockerfile"; : > "$CALLLOG.gateimage"
      echo "docker gate-build $3" >> "$CALLLOG"; exit 0
    fi
    echo "docker $*" >> "$CALLLOG"
    # the image build context: its file list (the last argument is the dir)
    for ctx; do :; done; echo "docker build context: $(ls "$ctx" | tr '\n' ' ')" >> "$CALLLOG" ;;
  push) echo "docker $*" >> "$CALLLOG"; [ -n "$FAKE_PUSH_FAIL" ] && exit 1
    : > "$CALLLOG.pushed" ;;
  inspect) echo "docker inspect" >> "$CALLLOG"; echo "ghcr.io/silgrid/polyforge-aihub@$FAKE_PUSH_DIGEST" ;;
  login) echo "docker login" >> "$CALLLOG"; cat >/dev/null; : > "$CALLLOG.loggedin" ;;
  # Registry knobs: FAKE_REGISTRY_MISSING - "not found"
  # until a docker push of this world succeeded; FAKE_REGISTRY_APPEARS_ON=<file>
  # - "not found" until <file> exists (another run pushes meanwhile);
  # FAKE_REGISTRY_UNREADABLE - no read works; FAKE_BUILDX_ERROR=<text> -
  # buildx fails with <text> while docker manifest still answers;
  # FAKE_REGISTRY_NEEDS_LOGIN - unauthorized until a docker login succeeded.
  # Otherwise the registry holds a tag when origin carries it as a release,
  # this world pushed an image, or FAKE_REGISTRY_HAS names it (another
  # build's tag in the same package). Any other buildx subcommand (a
  # build) is logged and fails: the release builds with docker build only.
  buildx) [ -n "$FAKE_NO_BUILDX" ] && { echo "docker: 'buildx' is not a docker command." >&2; exit 1; }
    case "$2" in
      imagetools)
    [ -n "$FAKE_REGISTRY_NEEDS_LOGIN" ] && [ ! -e "$CALLLOG.loggedin" ] && { echo "ERROR: unauthorized: authentication required" >&2; exit 1; }
    [ -n "$FAKE_REGISTRY_UNREADABLE" ] && { echo "ERROR: failed to authorize: 403 Forbidden" >&2; exit 1; }
    [ -n "$FAKE_BUILDX_ERROR" ] && { echo "ERROR: $FAKE_BUILDX_ERROR" >&2; exit 1; }
    registry_read_gate "$4"
    registry_has "$4" || { echo "ERROR: $4: not found" >&2; exit 1; }
    echo "Name: x"; echo "Digest: $FAKE_REGISTRY_DIGEST" ;;
      *) echo "docker buildx $*" >> "$CALLLOG"; echo "docker buildx $2: not faked" >&2; exit 1 ;;
    esac ;;
  # config/layer digests come BEFORE the Descriptor here, so only the
  # Descriptor-scoped read can find the manifest digest
  manifest)
    [ -n "$FAKE_REGISTRY_UNREADABLE" ] && { echo "unauthorized: authentication required" >&2; exit 1; }
    [ -n "$FAKE_REGISTRY_NEEDS_LOGIN" ] && [ ! -e "$CALLLOG.loggedin" ] && { echo "unauthorized: authentication required" >&2; exit 1; }
    registry_read_gate "$4"
    registry_has "$4" || { echo "no such manifest: $4" >&2; exit 1; }
    # a single-arch image: one object; config/layer digests come BEFORE the
    # Descriptor, so only the Descriptor-scoped read finds the manifest digest
    printf '{\n\t"Ref": "x",\n\t"SchemaV2Manifest": {\n\t\t"config": {\n\t\t\t"digest": "sha256:cccc"\n\t\t},\n\t\t"layers": [\n\t\t\t{\n\t\t\t\t"Digest": "sha256:dddd"\n\t\t\t}\n\t\t]\n\t},\n\t"Descriptor": {\n\t\t"mediaType": "m",\n\t\t"digest": "%s",\n\t\t"size": 952\n\t}\n}\n' "$FAKE_REGISTRY_DIGEST"
    ;;
esac
exit 0
`, 0o755)
	relWrite(t, filepath.Join(w.bin, "npm"), `#!/bin/sh
case "$1" in
  ci) echo "npm ci" >> "$CALLLOG" ;;
  # the dependency-audit gate's surface run (the engine's audit command,
  # when RELEASE_AUDIT_CMD is empty): a green report, whole tree and
  # production-only alike
  audit) echo "npm $*" >> "$CALLLOG"
    printf '{"auditReportVersion":2,"vulnerabilities":{},"metadata":{}}\n' ;;
  *) echo "npm $*" >> "$CALLLOG" ;;
esac
exit 0
`, 0o755)
	// The dependency-audit gate's --go surface: govulncheck answers a clean scan stream, whose config event the gate reads.
	relWrite(t, filepath.Join(w.bin, "go"), `#!/bin/sh
exit 0
`, 0o755)
	relWrite(t, filepath.Join(w.bin, "govulncheck"), `#!/bin/sh
[ "$1" = "-json" ] && printf '{"config":{}}\n'
exit 0
`, 0o755)
	relWrite(t, filepath.Join(w.bin, "gh"), `#!/bin/sh
# every repository a call targets (-R <repo>, or the <owner>/<repo> of an
# "api repos/..." path) is appended to $FAKE_GH/repos.log.
mkdir -p "$FAKE_GH"
prevr=
for a in "$@"; do [ "$prevr" = "-R" ] && echo "$a" >> "$FAKE_GH/repos.log"; prevr=$a; done
case "$1 $2" in "api repos/"*) echo "$2" | cut -d/ -f2-3 >> "$FAKE_GH/repos.log" ;; esac
jqexpr=
prev=
for a in "$@"; do
  if [ "$prev" = "--jq" ] || [ "$prev" = "-q" ]; then jqexpr=$a; fi
  case "$a" in
    --jq=*) jqexpr=${a#--jq=} ;;
    -q=*) jqexpr=${a#-q=} ;;
  esac
  prev=$a
done
gh_filter() { if [ -n "$jqexpr" ]; then jq -r "$jqexpr"; else cat; fi; }
cmd="$1 $2"
case "$cmd" in
  "release create")
    echo "gh release create $3" >> "$CALLLOG"
    # FAKE_GH_CREATE_FAIL: the create fails after the claim (#120's shape);
    # no release is left behind, but the attempted notes body is kept
    # outside the store (polyforge#14: a resume must publish the same bytes).
    if [ -n "$FAKE_GH_CREATE_FAIL" ]; then
      _p=""; for _a in "$@"; do
        [ "$_p" = "--notes-file" ] && cp "$_a" "$FAKE_GH/create-failed.body"
        _p=$_a
      done
      echo "tag $3 doesn't exist in the repo, aborting due to --verify-tag flag" >&2; exit 1
    fi
    tag="$3"; shift 3
    mkdir -p "$FAKE_GH/$tag"
    while [ $# -gt 0 ]; do
      case "$1" in
        # GitHub rejects a release body over 125000 characters: the stub
        # holds the byte side of that limit (>= a character count), so an
        # overlong body fails the create exactly like the real one (polyforge#14).
        --notes-file) _sz=$(wc -c <"$2")
          [ "$_sz" -le 125000 ] || { echo "gh: the release notes are $_sz bytes; GitHub rejects a body over 125000 characters" >&2; exit 1; }
          cp "$2" "$FAKE_GH/$tag/.body"; shift 2 ;;
        --title|-R) shift 2 ;;
        --verify-tag) shift ;;
        # a pre-release (the dev channel's): kept as a marker file
        --prerelease) : > "$FAKE_GH/$tag/.prerelease"; shift ;;
        *) cp "$1" "$FAKE_GH/$tag/"; shift ;;
      esac
    done
    echo "https://github.com/silgrid/polyforge/releases/tag/$tag" ;;
  "release view")
    d="$FAKE_GH/$3"; [ -d "$d" ] || { echo "release not found" >&2; exit 1; }
    [ -n "$FAKE_GH_VIEW_FAIL" ] && { echo "HTTP 502: Bad Gateway" >&2; exit 1; }
    case "$*" in *.body*) cat "$d/.body" ;; *isDraft*) cat "$d/.draft" 2>/dev/null || echo false ;; *) ls "$d" ;; esac ;;
  "release upload")
    # never --clobber: an asset already published is an error, like GitHub's
    echo "gh release upload $3" >> "$CALLLOG"
    d="$FAKE_GH/$3"; shift 3
    [ -d "$d" ] || { echo "release not found" >&2; exit 1; }
    while [ $# -gt 0 ]; do
      case "$1" in
        -R) shift 2 ;;
        --clobber) echo "gh release upload --clobber" >> "$CALLLOG"; shift ;;
        *) [ -e "$d/$(basename "$1")" ] && { echo "asset $(basename "$1") already exists" >&2; exit 1; }
           cp "$1" "$d/"; echo "gh release upload asset $(basename "$1")" >> "$CALLLOG"; shift ;;
      esac
    done ;;
  "release edit")
    echo "gh release edit $3 $4" >> "$CALLLOG"
    [ "$4" = --draft=false ] && rm -f "$FAKE_GH/$3/.draft" ;;
  "release download")
    d="$FAKE_GH/$3"; shift 3
    out=.; while [ $# -gt 0 ]; do case "$1" in -D) out="$2"; shift 2 ;; *) shift ;; esac; done
    for f in "$d"/*; do cp "$f" "$out/"; done ;;
  "api repos/"*)
    # merged-PR record: a sha listed in $FAKE_GH/pr-merges is some merged PR's
    # merge_commit_sha, and that PR record is the gate's association source (the
    # commit->pulls index is not modelled: the production gate never reads it).
    # pr-unmerged holds closed-but-unmerged PRs whose test-merge sha equals the
    # sha (merged_at null), pr-nosha holds closed PRs with no merge_commit_sha at
    # all, and pr-page2-merges holds page-2 merged PRs. Paged like the real list:
    # page 1 carries pr-merges then pr-unmerged then pr-nosha, page 2 carries
    # pr-page2-merges, and page 3 and beyond are empty.
    [ -n "$FAKE_GH_API_FAIL" ] && { echo "gh: HTTP 502" >&2; exit 1; }
    case "$2" in
      */pulls/[0-9]*)
        # one PR: $FAKE_GH/pull-<n> holds "merged <sha>" or
        # "unmerged <sha>"; no file is GitHub's 404; FAKE_GH_PULL_FAIL fails
        # the read itself (a transient API error).
        [ -n "$FAKE_GH_PULL_FAIL" ] && { echo "gh: HTTP 502 Bad Gateway" >&2; exit 1; }
        n=${2##*/}
        [ -f "$FAKE_GH/pull-$n" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
        read -r st sha < "$FAKE_GH/pull-$n"
        if [ "$st" = merged ]; then ma='"2026-01-01T00:00:00Z"'; else ma=null; fi
        printf '{"number":%s,"merged_at":%s,"merge_commit_sha":"%s"}' "$n" "$ma" "$sha" | gh_filter
        exit 0 ;;
      */pulls?*)
        page=1
        case "$2" in *page=*) page=${2##*page=} ;; esac
        case "$page" in *[!0-9]*) page=1 ;; esac
        now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
        emit_row() {
          [ "$first" = 1 ] || printf ','
          case "$1" in
            merged) printf '{"number":7,"state":"closed","merged_at":"%s","merge_commit_sha":"%s","updated_at":"%s"}' "$now" "$2" "$now" ;;
            unmerged) printf '{"number":7,"state":"closed","merged_at":null,"merge_commit_sha":"%s","updated_at":"%s"}' "$2" "$now" ;;
            nosha) printf '{"number":7,"state":"closed","merged_at":null,"merge_commit_sha":null,"updated_at":"%s"}' "$now" ;;
          esac
          first=0
        }
        emit_file() {
          [ -f "$1" ] || return 0
          while IFS= read -r s; do
            [ -n "$s" ] || continue
            emit_row "$2" "$s"
          done < "$1"
        }
        {
          printf '['
          first=1
          if [ "$page" = 1 ]; then
            emit_file "$FAKE_GH/pr-merges" merged
            emit_file "$FAKE_GH/pr-unmerged" unmerged
            emit_file "$FAKE_GH/pr-nosha" nosha
          elif [ "$page" = 2 ]; then
            emit_file "$FAKE_GH/pr-page2-merges" merged
          fi
          printf ']'
        } | gh_filter
        exit 0 ;;
    esac ;;
  "auth token") echo "gh auth token" >> "$CALLLOG"; echo tok ;;
  "api user")
    # gh api user -i: the response headers carry the token's scopes;
    # FAKE_GH_SCOPES models them (unset: no scopes header, like a
    # fine-grained token).
    case " $* " in
      *" -i "*) [ -n "$FAKE_GH_SCOPES" ] && printf 'HTTP/2.0 200 OK\r\nX-Oauth-Scopes: %s\r\n\r\n{"login":"me"}\n' "$FAKE_GH_SCOPES" ;;
      *) echo me ;;
    esac ;;
esac
exit 0
`, 0o755)
	return w
}

func (w *relWorld) commitOnMain(file, msg string) string {
	w.t.Helper()
	relWrite(w.t, filepath.Join(w.work, file), msg+"\n", 0o644)
	relGit(w.t, w.work, "add", "-A")
	relGit(w.t, w.work, "commit", "-q", "-m", msg)
	relGit(w.t, w.work, "push", "-q", "origin", "main")
	return relGit(w.t, w.work, "rev-parse", "HEAD")
}

// mergeOnMain lands a file as `gh pr merge --merge` does: a topic branch merged with --no-ff.
func (w *relWorld) mergeOnMain(file, content, msg string, recordPR bool) string {
	w.t.Helper()
	topic := "topic-" + filepath.Base(file)
	relGit(w.t, w.work, "checkout", "-q", "-b", topic)
	relWrite(w.t, filepath.Join(w.work, file), content, 0o644)
	relGit(w.t, w.work, "add", "-A")
	relGit(w.t, w.work, "commit", "-q", "-m", msg)
	relGit(w.t, w.work, "checkout", "-q", "main")
	relGit(w.t, w.work, "merge", "-q", "--no-ff", "-m", "Merge pull request from "+topic, topic)
	relGit(w.t, w.work, "branch", "-q", "-D", topic)
	relGit(w.t, w.work, "push", "-q", "origin", "main")
	sha := relGit(w.t, w.work, "rev-parse", "HEAD")
	if recordPR {
		w.recordPR(sha)
	}
	return sha
}

func (w *relWorld) landPR(file, msg string) string { return w.mergeOnMain(file, msg+"\n", msg, true) }

func (w *relWorld) recordPR(sha string) { w.recordPRIn("pr-merges", sha) }

func (w *relWorld) recordPRPage2(sha string) { w.recordPRIn("pr-page2-merges", sha) }

// recordUnmergedPR records a closed PR's test merge (merged_at null), which the gate must not accept.
func (w *relWorld) recordUnmergedPR(sha string) { w.recordPRIn("pr-unmerged", sha) }

// recordClosedPRWithoutSha adds a closed PR with a null merge_commit_sha, a shape the real API yields.
func (w *relWorld) recordClosedPRWithoutSha() { w.recordPRIn("pr-nosha", "x") }

func (w *relWorld) recordPRIn(list, sha string) {
	w.t.Helper()
	p := filepath.Join(w.fakeRel, list)
	if err := os.MkdirAll(w.fakeRel, 0o755); err != nil {
		w.t.Fatal(err)
	}
	f, err := os.OpenFile(p, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		w.t.Fatal(err)
	}
	defer f.Close()
	fmt.Fprintln(f, sha)
}

func (w *relWorld) env(extra ...string) []string {
	dockerCfg := filepath.Join(w.root, "dockercfg")
	if _, err := os.Stat(dockerCfg); err != nil {
		relWrite(w.t, filepath.Join(dockerCfg, "config.json"), `{"auths":{"ghcr.io":{}}}`, 0o644)
	}
	env := append(os.Environ(),
		"PATH="+w.bin+string(os.PathListSeparator)+os.Getenv("PATH"),
		"CALLLOG="+w.log, "FAKE_GH="+w.fakeRel, "FAKE_PUSH_DIGEST="+relFakeDigest, "FAKE_REGISTRY_DIGEST="+relFakeDigest,
		"DOCKER_CONFIG="+dockerCfg, "HOME="+w.root, "FAKE_ORIGIN="+w.origin,
		"GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@e", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@e",
		"RELEASE_XREFS_CMD=echo xrefs >> \"$CALLLOG\"",
		"RELEASE_AUDIT_CMD=echo audit >> \"$CALLLOG\"",
		"RELEASE_GH_REPO=silgrid/polyforge",
		// origin is a local bare repo, which release.sh refuses as a remote unless told which GitHub repo it stands for.
		"RELEASE_REMOTE_IS=silgrid/polyforge",
		"RELEASE_BUILD_CMD=echo build >> \"$CALLLOG\"; mkdir -p artifacts/release-$TAG; echo aihub-bin > artifacts/release-$TAG/aihub",
	)
	return append(env, extra...)
}

func (w *relWorld) run(extra []string, args ...string) (string, error) {
	c := exec.Command("sh", append([]string{w.script}, args...)...)
	c.Dir = w.work
	c.Env = w.env(extra...)
	out, err := c.CombinedOutput()
	return string(out), err
}

// relPins writes the green batch's pins file: the owner repo's pin and any other repos of the group.
func (w *relWorld) relPins(pin string, extra map[string]string) string {
	w.t.Helper()
	repos := map[string]string{"polyforge": pin}
	for k, v := range extra {
		repos[k] = v
	}
	doc := map[string]any{"batch": "wi_b", "repos": repos}
	b, err := json.Marshal(doc)
	if err != nil {
		w.t.Fatal(err)
	}
	p := filepath.Join(w.root, "pins.json")
	relWrite(w.t, p, string(b)+"\n", 0o644)
	return p
}

// runPinned pins the clone's HEAD, as the release step does.
func (w *relWorld) runPinned(extra []string, args ...string) (string, error) {
	p := w.relPins(relGit(w.t, w.work, "rev-parse", "HEAD"), nil)
	return w.run(extra, append(args, "--pins", p)...)
}

func (w *relWorld) calls() []string {
	b, _ := os.ReadFile(w.log)
	var out []string
	for _, l := range strings.Split(string(b), "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

func (w *relWorld) originTags() string {
	return relGit(w.t, w.origin, "tag", "-l")
}

func relIndex(calls []string, prefix string) int {
	for i, c := range calls {
		if strings.HasPrefix(c, prefix) {
			return i
		}
	}
	return -1
}

func TestReleaseScriptHappyPathOrderAndAssets(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	out, err := w.runPinned(nil)
	if err != nil {
		t.Fatalf("release failed: %v\n%s", err, out)
	}
	calls := w.calls()
	order := []string{"xrefs", "build", "audit", "docker build", "git push", "docker push", "docker inspect", "gh release create"}
	last := -1
	for _, p := range order {
		i := relIndex(calls, p)
		if i < 0 || i <= last {
			t.Fatalf("effect %q out of order or missing in %v", p, calls)
		}
		last = i
	}
	for _, c := range calls {
		if strings.Contains(c, "force") || (strings.HasPrefix(c, "git push") && strings.Contains(c, " -f")) {
			t.Fatalf("forced operation: %s", c)
		}
		if strings.HasPrefix(c, "docker buildx") || strings.Contains(c, "workstation") {
			t.Fatalf("the release must build no workstation image: %s", c)
		}
	}
	if !strings.Contains(strings.Join(calls, "\n"), "docker build -f deploy/Dockerfile -t ghcr.io/silgrid/polyforge-aihub:v1.2.1") {
		t.Fatalf("image build line wrong: %v", calls)
	}
	if relIndex(calls, "docker build context: aihub ") < 0 {
		t.Fatalf("image build context must carry exactly the aihub binary: %v", calls)
	}
	if got := w.originTags(); !strings.Contains(got, "v1.2.1") {
		t.Fatalf("v1.2.1 not on origin: %q", got)
	}
	if relIndex(calls, "npm ") >= 0 {
		t.Fatalf("the release must run no npm step: %v", calls)
	}
	rel := filepath.Join(w.fakeRel, "v1.2.1")
	relFiles := []string{"aihub-image.digest", "SHA256SUMS", "release-manifest.json", ".body"}
	for _, f := range relFiles {
		if _, err := os.Stat(filepath.Join(rel, f)); err != nil {
			t.Fatalf("release missing %s: %v", f, err)
		}
	}
	if ents, _ := os.ReadDir(rel); len(ents) != len(relFiles) {
		t.Fatalf("release has %d files, want exactly %v (no binary asset: the aihub binary ships inside the image)", len(ents), relFiles)
	}
	dg, _ := os.ReadFile(filepath.Join(rel, "aihub-image.digest"))
	if strings.TrimSpace(string(dg)) != relFakeDigest {
		t.Fatalf("digest file = %q", dg)
	}
	sums, _ := os.ReadFile(filepath.Join(rel, "SHA256SUMS"))
	if n := strings.Count(string(sums), "\n"); n != 1 || !strings.Contains(string(sums), "  aihub-image.digest\n") {
		t.Fatalf("SHA256SUMS should cover exactly the 1 payload file aihub-image.digest: %q", sums)
	}
	head := relGit(t, w.work, "rev-parse", "HEAD")
	if man, _ := os.ReadFile(filepath.Join(rel, "release-manifest.json")); string(man) != relManifest("v1.2.1", head, string(sums)) {
		t.Fatalf("release-manifest.json = %q, want the tag, the commit and every SHA256SUMS payload", man)
	}
	tail := strings.Split(strings.TrimSpace(out), "\n")
	tail = tail[len(tail)-3:]
	want := []string{"version=v1.2.1", "commit=" + head, "notes=https://github.com/silgrid/polyforge/releases/tag/v1.2.1"}
	for i := range want {
		if tail[i] != want[i] {
			t.Fatalf("tail line %d = %q want %q\n%s", i, tail[i], want[i], out)
		}
	}
	vout, verr := w.run(nil, "--verify", "v1.2.1")
	if verr != nil {
		t.Fatalf("verify of fresh release failed: %v\n%s", verr, vout)
	}
	for _, want := range []string{"PASS exactly the 1 payload asset + SHA256SUMS + release-manifest.json", "PASS sha256sum -c SHA256SUMS"} {
		if !strings.Contains(vout, want) {
			t.Fatalf("verify of the fresh release lacks %q:\n%s", want, vout)
		}
	}
}

// The design-doc cross-reference gate is the release's first check. The fake repo has no check-xrefs.py, so the default command
// fails there too.
func TestReleaseScriptXrefsGateFailsBeforeTests(t *testing.T) {
	for name, cmd := range map[string]string{
		"override": "RELEASE_XREFS_CMD=echo xrefs >> \"$CALLLOG\"; exit 3",
		"default":  "RELEASE_XREFS_CMD=",
	} {
		t.Run(name, func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.2.0"}, nil)
			out, err := w.runPinned([]string{cmd})
			if err == nil {
				t.Fatalf("release passed with a failing xrefs gate:\n%s", out)
			}
			if !strings.Contains(out, "design-doc cross-reference check failed") && !strings.Contains(out, "python3 not found") {
				t.Fatalf("no clear xrefs message:\n%s", out)
			}
			if !strings.Contains(out, "nothing built or published") {
				t.Fatalf("message does not say nothing was published:\n%s", out)
			}
			for _, p := range []string{"build", "docker", "git push", "gh release"} {
				if i := relIndex(w.calls(), p); i >= 0 {
					t.Fatalf("%q ran after the xrefs gate failed: %v", p, w.calls())
				}
			}
			if got := w.originTags(); strings.Contains(got, "v1.2.1") {
				t.Fatalf("tag pushed: %q", got)
			}
		})
	}
}

func relAuditCmd(t *testing.T, w *relWorld) string {
	t.Helper()
	cmd := exec.Command("node", "tools/gate/lib/audit.mjs")
	cmd.Dir = w.work
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("release audit command: %v", err)
	}
	if strings.TrimSpace(string(out)) == "" {
		t.Fatal("empty audit command")
	}
	return strings.TrimSpace(string(out))
}

func TestReleaseScriptAudit(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	relWrite(t, filepath.Join(w.work, "go.mod"), "module example.invalid/rel\n\ngo 1.21\n", 0o644)
	relWrite(t, filepath.Join(w.work, "package.json"), "{\"name\":\"rel\",\"scripts\":{\"lint\":\"true\"}}\n", 0o644)
	relWrite(t, filepath.Join(w.work, "package-lock.json"), "{\"lockfileVersion\":3}\n", 0o644)
	relWrite(t, filepath.Join(w.work, ".polyforge", "verify-scope.conf"),
		"stack=go\nfast_gate=echo gate-fast\nfull_command=echo gate-full\naudit_prod_level=moderate\n", 0o644)
	relGit(t, w.work, "add", "-A")
	relGit(t, w.work, "commit", "-q", "-m", "an auditable tree")
	relGit(t, w.work, "push", "-q", "origin", "main")
	// The PR-only gate accepts the tree only as a merged PR.
	w.recordPR(relGit(t, w.work, "rev-parse", "HEAD"))

	out, err := w.runPinned([]string{"RELEASE_AUDIT_CMD="})
	if err != nil {
		t.Fatalf("release failed: %v\n%s", err, out)
	}
	want := relAuditCmd(t, w)
	if !strings.Contains(want, "--npm-prod-level moderate") {
		t.Fatalf("the world's engine report must carry the declared level: %q", want)
	}
	if !strings.Contains(out, "release: dependency-audit gate: "+want+"\n") {
		t.Fatalf("the release's invocation log must name the engine's audit command verbatim:\n%s\nwant: %s", out, want)
	}
	calls := w.calls()
	iBuild := relIndex(calls, "build")
	iAudit := relIndex(calls, "npm audit")
	iImage := relIndex(calls, "docker build")
	if iBuild < 0 || iAudit < 0 || iImage < 0 || !(iBuild < iAudit && iAudit < iImage) {
		t.Fatalf("the audit must run after the binary build and before the image build: %v", calls)
	}
	if flat := strings.Join(calls, "\n"); !strings.Contains(flat, "--include=dev") || !strings.Contains(flat, "--omit=dev") {
		t.Fatalf("the audit command's npm surface must run both audits:\n%s", flat)
	}
	if got := w.originTags(); !strings.Contains(got, "v1.2.1") {
		t.Fatalf("v1.2.1 not on origin: %q", got)
	}
}

// Without an audit command the release refuses rather than skip the gate.
func TestReleaseScriptAuditGateStopsBeforePublish(t *testing.T) {
	t.Run("override fails", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		out, err := w.runPinned([]string{"RELEASE_AUDIT_CMD=echo audit >> \"$CALLLOG\"; exit 1"})
		if err == nil {
			t.Fatalf("release passed with a failing audit gate:\n%s", out)
		}
		if !strings.Contains(out, "dependency-audit gate failed") {
			t.Fatalf("no clear audit message:\n%s", out)
		}
		if !strings.Contains(out, "nothing published") {
			t.Fatalf("message does not say nothing was published:\n%s", out)
		}
		if relIndex(w.calls(), "build") < 0 {
			t.Fatalf("the build did not run before the audit gate: %v", w.calls())
		}
		for _, p := range []string{"docker", "git push", "gh release"} {
			if i := relIndex(w.calls(), p); i >= 0 {
				t.Fatalf("%q ran after the audit gate failed: %v", p, w.calls())
			}
		}
		if got := w.originTags(); strings.Contains(got, "v1.2.1") {
			t.Fatalf("tag pushed: %q", got)
		}
	})
	t.Run("no engine audit command refuses", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		out, err := w.runPinned([]string{"RELEASE_AUDIT_CMD="})
		if err == nil {
			t.Fatalf("release passed with no audit command to run:\n%s", out)
		}
		if !strings.Contains(out, "dependency-audit command") {
			t.Fatalf("no clear audit message:\n%s", out)
		}
		if !strings.Contains(out, "nothing published") {
			t.Fatalf("message does not say nothing was published:\n%s", out)
		}
		for _, p := range []string{"docker", "git push", "gh release"} {
			if i := relIndex(w.calls(), p); i >= 0 {
				t.Fatalf("%q ran after the audit refusal: %v", p, w.calls())
			}
		}
		if got := w.originTags(); strings.Contains(got, "v1.2.1") {
			t.Fatalf("tag pushed: %q", got)
		}
	})
}

func TestReleaseScriptVersionFloorAndBump(t *testing.T) {
	cases := []struct {
		name          string
		origin, local []string
		args          []string
		want          string
	}{
		{"default patch", []string{"v1.2.0", "v1.10.1"}, nil, nil, "v1.10.2"},
		{"patch", []string{"v1.2.0", "v1.10.1"}, nil, []string{"patch"}, "v1.10.2"},
		{"origin newer than local", []string{"v1.2.0", "v3.1.4"}, nil, []string{"patch"}, "v3.1.5"},
		{"local tag newer than origin is ignored", []string{"v1.2.0"}, []string{"v1.9.0"}, nil, "v1.2.1"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, c.origin, c.local)
			out, err := w.runPinned(nil, c.args...)
			if err != nil {
				t.Fatalf("release failed: %v\n%s", err, out)
			}
			if !strings.Contains(out, "version="+c.want+"\n") {
				t.Fatalf("want version %s, got:\n%s", c.want, out)
			}
		})
	}
	t.Run("origin tag unseen locally is honored", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		relGit(t, w.work, "tag", "-a", "-m", "x", "v7.0.0", "HEAD~1")
		relGit(t, w.work, "push", "-q", "origin", "v7.0.0")
		relGit(t, w.work, "tag", "-d", "v7.0.0")
		out, err := w.runPinned(nil)
		if err != nil || !strings.Contains(out, "version=v7.0.1\n") {
			t.Fatalf("err=%v\n%s", err, out)
		}
	})
}

func TestReleaseScriptTagTakenOnOriginStopsBeforePublish(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	build := "echo build >> \"$CALLLOG\"; mkdir -p artifacts/release-$TAG; echo bin > artifacts/release-$TAG/aihub; " +
		"git tag -a -m other \"$TAG\" HEAD~1 && git push -q origin \"$TAG\" && git tag -d \"$TAG\" >/dev/null"
	out, err := w.runPinned([]string{"RELEASE_BUILD_CMD=" + build})
	if err == nil {
		t.Fatalf("expected failure\n%s", out)
	}
	calls := w.calls()
	if relIndex(calls, "docker push") >= 0 || relIndex(calls, "gh release create") >= 0 {
		t.Fatalf("published despite taken tag: %v", calls)
	}
	if _, serr := os.Stat(filepath.Join(w.fakeRel, "v1.2.1")); serr == nil {
		t.Fatal("release created")
	}
	if relGit(t, w.work, "tag", "-l", "v1.2.1") != "" {
		t.Fatal("our local claim tag was left behind")
	}
}

// An image tag already in the package was published by another build, so a fresh release refuses before any work.
func TestReleaseScriptRefusesAnImageTagAlreadyInThePackage(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	out, err := w.runPinned([]string{"FAKE_REGISTRY_HAS=v1.2.1"})
	if err == nil {
		t.Fatalf("expected the release to refuse an image tag already in the package\n%s", out)
	}
	for _, want := range []string{"ghcr.io/silgrid/polyforge-aihub:v1.2.1 already exists in the registry", "no release of origin to resume", "RELEASE_IMAGE", "no version claimed"} {
		if !strings.Contains(out, want) {
			t.Errorf("refusal lacks %q\n%s", want, out)
		}
	}
	if c := w.calls(); len(c) != 0 {
		t.Fatalf("work happened despite the refusal: %v", c)
	}
	if got := w.originTags(); strings.Contains(got, "v1.2.1") {
		t.Fatalf("tag claimed despite the refusal: %q", got)
	}
	out, err = w.runPinned(nil)
	if err != nil || !strings.Contains(out, "image ghcr.io/silgrid/polyforge-aihub:v1.2.1 is not in the registry yet") || !strings.Contains(out, "version=v1.2.1") {
		t.Fatalf("with the tag absent the release goes on: %v\n%s", err, out)
	}
}

func TestReleaseScriptLsRemoteFailureIsFatalBeforeAnyWork(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, []string{"v9.0.0"})
	out, err := w.runPinned([]string{"FAKE_LSREMOTE_FAIL=1"})
	if err == nil || !strings.Contains(out, "ls-remote") {
		t.Fatalf("expected a fatal ls-remote failure: %v\n%s", err, out)
	}
	if c := w.calls(); len(c) != 0 {
		t.Fatalf("work happened despite the failing ls-remote (tests/build/push): %v", c)
	}
}

// One release tag on HEAD is resumed; two leave no single version to resume.
func TestReleaseScriptRefusesAHeadWithTwoReleaseTags(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	relGit(t, w.work, "tag", "-a", "-m", "v1.3.0", "v1.3.0")
	relGit(t, w.work, "tag", "v1.3.1")
	relGit(t, w.work, "push", "-q", "origin", "v1.3.0", "v1.3.1")
	out, err := w.runPinned(nil)
	if err == nil {
		t.Fatalf("expected a refusal\n%s", out)
	}
	for _, want := range []string{"more than one release tag", "v1.3.0 v1.3.1", "nothing published"} {
		if !strings.Contains(out, want) {
			t.Errorf("message lacks %q\n%s", want, out)
		}
	}
	if c := w.calls(); len(c) != 0 {
		t.Fatalf("something ran before the refusal: %v", c)
	}
	if got := w.originTags(); strings.Contains(got, "v1.3.2") {
		t.Fatalf("a third version was cut: %q", got)
	}
}

func TestReleaseScriptPostFailTextIsAccurate(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	out, err := w.runPinned([]string{"FAKE_PUSH_FAIL=1"})
	if err == nil {
		t.Fatalf("expected failure\n%s", out)
	}
	for _, want := range []string{"FAILED AFTER v1.2.1 WAS CLAIMED", "failing step: docker push", "NOT\nburned", "resumes it", "immutable", "local files that survive: artifacts/release-v1.2.1/aihub (the built\n    binary)", "staging directory"} {
		if !strings.Contains(out, want) {
			t.Errorf("post-fail text lacks %q\n%s", want, out)
		}
	}
	for _, bad := range []string{"delete the tag by hand", "BURNED", "Do not retry", "pf-darwin"} {
		if strings.Contains(out, bad) {
			t.Errorf("post-fail text must not say %q\n%s", bad, out)
		}
	}
}

func TestReleaseScriptRefusals(t *testing.T) {
	t.Run("dirty tree", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.0.0"}, nil)
		relWrite(t, filepath.Join(w.work, "README"), "dirty\n", 0o644)
		out, err := w.runPinned(nil)
		if err == nil || !strings.Contains(out, "dirty") || len(w.calls()) != 0 {
			t.Fatalf("err=%v calls=%v\n%s", err, w.calls(), out)
		}
	})
	t.Run("HEAD off the default branch's history", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.0.0"}, nil)
		relWrite(t, filepath.Join(w.work, "third"), "3\n", 0o644)
		relGit(t, w.work, "add", "-A")
		relGit(t, w.work, "commit", "-q", "-m", "unpushed")
		out, err := w.runPinned(nil)
		if err == nil || !strings.Contains(out, "not on the history of origin/main") || len(w.calls()) != 0 {
			t.Fatalf("err=%v calls=%v\n%s", err, w.calls(), out)
		}
	})
	t.Run("bad bump", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.0.0"}, nil)
		if _, err := w.runPinned(nil, "huge"); err == nil {
			t.Fatal("expected failure")
		}
	})
	// minor and major need the owner's decision, which the script cannot judge.
	for _, bump := range []string{"minor", "major"} {
		t.Run(bump+" refused", func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.10.1"}, nil)
			out, err := w.runPinned(nil, bump)
			if err == nil || !strings.Contains(out, "bump "+bump+" refused") || !strings.Contains(out, "owner") || len(w.calls()) != 0 {
				t.Fatalf("err=%v calls=%v\n%s", err, w.calls(), out)
			}
		})
	}
}

func TestReleaseScriptNotesGeneratedWhenMissing(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	if out, err := w.runPinned(nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	body, _ := os.ReadFile(filepath.Join(w.fakeRel, "v1.2.1", ".body"))
	if !strings.Contains(string(body), "second change") || !strings.Contains(string(body), "v1.2.0") {
		t.Fatalf("generated notes lack the log: %q", body)
	}
	if relGit(t, w.work, "status", "--porcelain", "--", "docs") != "" {
		t.Fatal("generated notes were written into the worktree")
	}
}

func TestReleaseScriptCommittedNotesUsedAsIs(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	w.mergeOnMain(filepath.Join("docs", "release-notes", "v1.2.1.md"), "# hand written\n", "notes", true)
	if out, err := w.runPinned(nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	body, _ := os.ReadFile(filepath.Join(w.fakeRel, "v1.2.1", ".body"))
	if !strings.HasPrefix(string(body), "# hand written\n\n## Integration batch\n\n") || !strings.Contains(string(body), "green integrate batch `wi_b`") {
		t.Fatalf("notes = %q", body)
	}
	if got := relGit(t, w.work, "status", "--porcelain"); got != "" {
		t.Fatalf("the release changed the worktree: %q", got)
	}
}

// A human's notes are the human's to shorten, so an overlong file refuses the release and is never truncated.
func TestReleaseScriptCommittedNotesTooLongRefused(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	w.mergeOnMain(filepath.Join("docs", "release-notes", "v1.2.1.md"),
		"# hand written\n\n"+strings.Repeat("x", 130000), "overlong notes", true)
	out, err := w.runPinned(nil)
	if err == nil || !strings.Contains(out, "no version claimed") || !strings.Contains(out, "125000") {
		t.Fatalf("an overlong committed notes file must refuse before the claim: %v\n%s", err, out)
	}
	if got := w.originTags(); got != "v1.2.0" {
		t.Fatalf("origin tags = %q, want the claim never reached origin", got)
	}
	for _, c := range w.calls() {
		if strings.HasPrefix(c, "docker build") || strings.HasPrefix(c, "docker push") || strings.HasPrefix(c, "gh release create") || strings.Contains(c, "refs/tags/v1.2.1") {
			t.Fatalf("the refusal must come before anything is built or published (r1#2): %v", w.calls())
		}
	}
}

// relLongNotesWorld has commits enough to push the generated list far over the byte limit, each through a merged PR.
func relLongNotesWorld(t *testing.T, prs, subjectLen int) *relWorld {
	t.Helper()
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	for i := 0; i < prs; i++ {
		w.landPR(fmt.Sprintf("long-%03d", i), fmt.Sprintf("change %03d %s", i, strings.Repeat("x", subjectLen)))
	}
	return w
}

// The compare link is built on the previous release's commit id, never on its tag name.
func TestReleaseScriptNotesTooLongAreTruncated(t *testing.T) {
	w := relLongNotesWorld(t, 80, 2000)
	prev := relGit(t, w.work, "rev-parse", "v1.2.0^{commit}")
	head := relGit(t, w.work, "rev-parse", "HEAD")
	out, err := w.runPinned(nil)
	if err != nil {
		t.Fatalf("an overlong commit list must still release: %v\n%s", err, out)
	}
	body, err := os.ReadFile(filepath.Join(w.fakeRel, "v1.2.1", ".body"))
	if err != nil {
		t.Fatalf("no published notes: %v", err)
	}
	if n := len(body); n > 125000 {
		t.Fatalf("the notes are %d bytes, over the 125000 limit:\n%.300s…", n, body)
	}
	notes := string(body)
	if !strings.Contains(notes, "change 079") || strings.Contains(notes, "change 000") {
		t.Fatalf("the truncated list must keep the NEWEST commits and drop the oldest:\n%.500s…", notes)
	}
	m := regexp.MustCompile(`还有 (\d+) 个提交未列出`).FindStringSubmatch(notes)
	if m == nil {
		t.Fatalf("the truncated list must end with a 「还有 N 个提交」 notice:\n%.500s…", notes)
	}
	dropped, _ := strconv.Atoi(m[1])
	listed := len(regexp.MustCompile(`(?m)^- `).FindAllString(notes, -1))
	total := len(strings.Split(strings.TrimSpace(relGit(t, w.work, "log", "--oneline", "v1.2.0..HEAD")), "\n"))
	if listed < 1 || listed+dropped != total {
		t.Fatalf("dropped=%d listed=%d total=%d: the notice must name exactly the dropped commits", dropped, listed, total)
	}
	if !strings.Contains(notes, "https://github.com/silgrid/polyforge/compare/"+prev+"..."+head) {
		t.Fatalf("the notice must carry a compare link on the previous release's commit id:\n%.500s…", notes)
	}
	if strings.Contains(notes, "/compare/v1.2.0") {
		t.Fatalf("the compare link must not use the tag name (a downstream origin may carry an older tag of the same name):\n%.500s…", notes)
	}
	gate := strings.Index(notes, "## Integration batch")
	notice := strings.Index(notes, "还有 ")
	if gate < 0 || notice < 0 || notice > gate {
		t.Fatalf("the notes must still end with the batch section after the notice:\n%.500s…", notes)
	}
	if last := strings.LastIndex(notes, "## "); last != gate {
		t.Fatalf("the batch section must be the notes' last section (r1#5):\n%.500s…", notes)
	}
}

func TestReleaseScriptNotesTooLongResume(t *testing.T) {
	w := relLongNotesWorld(t, 80, 2000)
	if out, err := w.runPinned([]string{"FAKE_GH_CREATE_FAIL=1"}); err == nil || !strings.Contains(out, "FAILED AFTER v1.2.1 WAS CLAIMED") {
		t.Fatalf("setup: the first run must fail at the release create, after the claim: %v\n%s", err, out)
	}
	first, err := os.ReadFile(filepath.Join(w.fakeRel, "create-failed.body"))
	if err != nil {
		t.Fatalf("the failed create must keep its attempted notes for the comparison: %v", err)
	}
	out, err := w.runPinned(nil)
	if err != nil || !strings.Contains(out, "resuming v1.2.1") {
		t.Fatalf("the re-run must resume the claimed version: %v\n%s", err, out)
	}
	second, err := os.ReadFile(filepath.Join(w.fakeRel, "v1.2.1", ".body"))
	if err != nil {
		t.Fatalf("no published notes: %v", err)
	}
	if !bytes.Equal(first, second) {
		t.Fatalf("the resume's notes must be byte-identical to the first attempt:\nfirst %.200q\nsecond %.200q", first, second)
	}
	if n := len(second); n > 125000 {
		t.Fatalf("the resumed notes are %d bytes, over the limit", n)
	}
}

func TestReleaseScriptLoginWhenNotLoggedIn(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	empty := filepath.Join(w.root, "emptycfg")
	relWrite(t, filepath.Join(empty, "config.json"), `{}`, 0o644)
	if out, err := w.runPinned([]string{"DOCKER_CONFIG=" + empty}); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if relIndex(w.calls(), "docker login") < 0 {
		t.Fatalf("no login: %v", w.calls())
	}
}

// publishFake marks the image as pushed too: --verify reads it from the registry.
func (w *relWorld) publishFake(tag string, files map[string]string) {
	d := filepath.Join(w.fakeRel, tag)
	for n, c := range files {
		relWrite(w.t, filepath.Join(d, n), c, 0o644)
	}
	relWrite(w.t, filepath.Join(d, ".body"), "notes\n", 0o644)
	relWrite(w.t, w.log+".pushed", "", 0o644)
}

// goodRelease's manifest names the tag's commit on origin, empty when origin has no such tag.
func (w *relWorld) goodRelease(tag string) map[string]string {
	w.t.Helper()
	f := map[string]string{
		"aihub-image.digest": relFakeDigest + "\n",
	}
	var sums strings.Builder
	fmt.Fprintf(&sums, "%x  %s\n", sha256.Sum256([]byte(f["aihub-image.digest"])), "aihub-image.digest")
	f["SHA256SUMS"] = sums.String()
	commit, _ := exec.Command("git", "-C", w.origin, "rev-list", "-n", "1", tag).Output()
	f["release-manifest.json"] = relManifest(tag, strings.TrimSpace(string(commit)), sums.String())
	return f
}

func TestReleaseScriptVerify(t *testing.T) {
	cases := []struct {
		name   string
		tag    string
		origin []string
		mut    func(f map[string]string)
		env    []string
		fail   string // substring of the FAIL line; empty = expect pass
	}{
		{name: "pass", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"}},
		{name: "pass first release", tag: "v1.0.0", origin: []string{"v1.0.0"}},
		{name: "checksum mismatch (image digest file)", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) { f["aihub-image.digest"] = "sha256:" + strings.Repeat("b", 64) + "\n" }, fail: "sha256sum"},
		{name: "wrong asset set", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) { f["extra.txt"] = "x" }, fail: "asset set"},
		{name: "missing image digest file", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) { delete(f, "aihub-image.digest") }, fail: "asset set"},
		{name: "missing manifest", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) { delete(f, "release-manifest.json") }, fail: "asset set"},
		{name: "manifest names another commit", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) {
				f["release-manifest.json"] = relManifest("v1.3.0", strings.Repeat("0", 40), f["SHA256SUMS"])
			}, fail: "release-manifest.json"},
		{name: "manifest misses a payload", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) {
				f["release-manifest.json"] = relManifest("v1.3.0", "x", "")
			}, fail: "release-manifest.json"},
		{name: "digest mismatch", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			env: []string{"FAKE_REGISTRY_DIGEST=sha256:bbbb"}, fail: "digest mismatch"},
		// Without buildx the digest is read from `docker manifest inspect -v`: one object, the lowercase "digest" inside "Descriptor".
		{name: "no buildx: the aihub digest reads through the manifest fallback", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			env: []string{"FAKE_NO_BUILDX=1"}},
		{name: "digest mismatch via manifest fallback (the aihub image)", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			env: []string{"FAKE_NO_BUILDX=1", "FAKE_REGISTRY_DIGEST=sha256:bbbb"}, fail: "digest mismatch"},
		{name: "non-monotonic", tag: "v1.2.0", origin: []string{"v1.02.0", "v1.2.0"}, fail: "monotonic"},
		{name: "newer tag exists", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0", "v1.4.0"}, fail: "not strictly greater"},
		{name: "equal key spelling exists", tag: "v1.3.0", origin: []string{"v1.3.0", "v1.03.0"}, fail: "not strictly greater"},
		{name: "digest file not canonical", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			mut: func(f map[string]string) { f["aihub-image.digest"] = imageRepoDigest(relFakeDigest) + "\n" }, fail: "aihub-image.digest format"},
		{name: "ls-remote fails", tag: "v1.3.0", origin: []string{"v1.2.0", "v1.3.0"},
			env: []string{"FAKE_LSREMOTE_FAIL=1"}, fail: "ls-remote"},
		{name: "bad format", tag: "1.3", origin: []string{"v1.2.0"}, fail: "tag format"},
		{name: "tag not on origin", tag: "v1.3.0", origin: []string{"v1.2.0"}, fail: "not found on origin"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, c.origin, nil)
			f := w.goodRelease(c.tag)
			if c.mut != nil {
				c.mut(f)
			}
			w.publishFake(c.tag, f)
			before := relGit(t, w.origin, "tag", "-l")
			out, err := w.run(c.env, "--verify", c.tag)
			if c.fail == "" {
				if err != nil || !strings.Contains(out, "PASS") || strings.Contains(out, "FAIL") {
					t.Fatalf("expected pass: %v\n%s", err, out)
				}
			} else {
				ok := false
				for _, l := range strings.Split(out, "\n") {
					if strings.HasPrefix(l, "FAIL") && strings.Contains(l, c.fail) {
						ok = true
					}
				}
				if err == nil || !ok {
					t.Fatalf("expected FAIL containing %q: err=%v\n%s", c.fail, err, out)
				}
			}
			if len(w.calls()) != 0 || relGit(t, w.origin, "tag", "-l") != before {
				t.Fatalf("verify mutated state: calls=%v", w.calls())
			}
		})
	}
}

// A run without --pins must not fall back to a branch head.
func TestReleaseScriptRequiresPins(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	out, err := w.run(nil)
	if err == nil || !strings.Contains(out, "--pins") || !strings.Contains(out, "nothing built or published") {
		t.Fatalf("a release without pins must refuse naming --pins: %v\n%s", err, out)
	}
	if c := w.calls(); len(c) != 0 {
		t.Fatalf("work happened despite the missing pins: %v", c)
	}
	if got := w.originTags(); strings.Contains(got, "v1.2.1") {
		t.Fatalf("a version was claimed: %q", got)
	}
}

func TestReleaseScriptReleasesThePinnedCommitBehindTheHead(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	pin := w.landPR("pinned-change", "the batch's pinned commit")
	head := w.landPR("after-the-batch", "landed after the batch closed")
	relGit(t, w.work, "checkout", "-q", "--detach", pin) // the step sits the owner repo at its pin
	p := w.relPins(pin, nil)
	out, err := w.run(nil, "--pins", p)
	if err != nil {
		t.Fatalf("the pinned commit behind the head must release: %v\n%s", err, out)
	}
	for _, want := range []string{"version=v1.2.1\n", "commit=" + pin + "\n"} {
		if !strings.Contains(out, want) {
			t.Fatalf("output lacks %q:\n%s", want, out)
		}
	}
	if got := relGit(t, w.origin, "rev-list", "-n", "1", "v1.2.1"); got != pin {
		t.Fatalf("v1.2.1 points at %s, want the pin %s", got, pin)
	}
	if got := relGit(t, w.origin, "rev-parse", "main"); got != head {
		t.Fatalf("origin/main = %s, want the head the batch did not cover (%s), untouched", got, head)
	}
	if vout, verr := w.run(nil, "--verify", "v1.2.1"); verr != nil {
		t.Fatalf("verify: %v\n%s", verr, vout)
	}
}

func TestReleaseScriptRefusesAHeadNoPinNames(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	pin := relGit(t, w.work, "rev-parse", "HEAD~1")
	p := w.relPins(pin, nil)
	out, err := w.run(nil, "--pins", p)
	if err == nil || !strings.Contains(out, "none of the pins") || !strings.Contains(out, "nothing built or published") {
		t.Fatalf("a HEAD no pin names must refuse: %v\n%s", err, out)
	}
	if c := w.calls(); len(c) != 0 {
		t.Fatalf("work happened despite the pin mismatch: %v", c)
	}
}

// The release lane checks this before it runs the script; this refusal is the script's backstop.
func TestReleaseScriptRefusesAPinOffTheDefaultBranch(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	relGit(t, w.work, "checkout", "-q", "-b", "side")
	relWrite(t, filepath.Join(w.work, "side.txt"), "off the branch\n", 0o644)
	relGit(t, w.work, "add", "-A")
	relGit(t, w.work, "commit", "-q", "-m", "a commit no default branch carries")
	off := relGit(t, w.work, "rev-parse", "HEAD")
	relGit(t, w.work, "checkout", "-q", "--detach", off)
	p := w.relPins(off, nil)
	out, err := w.run(nil, "--pins", p)
	if err == nil || !strings.Contains(out, "not on the history of origin/main") || !strings.Contains(out, "nothing built or published") {
		t.Fatalf("an off-branch pin must refuse: %v\n%s", err, out)
	}
	if c := w.calls(); len(c) != 0 {
		t.Fatalf("work happened despite the off-branch pin: %v", c)
	}
	if got := w.originTags(); strings.Contains(got, "v1.2.1") {
		t.Fatalf("a version was claimed: %q", got)
	}
}

// The pins file is the procedure's whole input, so no broken shape may fall back silently.
func TestReleaseScriptRefusesAMalformedPinsFile(t *testing.T) {
	head := ""
	for name, body := range map[string]string{
		"not JSON":            "not json at all",
		"no batch":            `{"repos":{"polyforge":"PLACEHOLDER"}}`,
		"no repos":            `{"batch":"wi_b"}`,
		"empty repos":         `{"batch":"wi_b","repos":{}}`,
		"a short sha":         `{"batch":"wi_b","repos":{"polyforge":"deadbeef"}}`,
		"a non-string batch":  `{"batch":42,"repos":{"polyforge":"PLACEHOLDER"}}`,
		"a non-string commit": `{"batch":"wi_b","repos":{"polyforge":42}}`,
	} {
		t.Run(name, func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.2.0"}, nil)
			if head == "" {
				head = relGit(t, w.work, "rev-parse", "HEAD")
			}
			p := filepath.Join(w.root, "pins.json")
			relWrite(t, p, strings.ReplaceAll(body, "PLACEHOLDER", head), 0o644)
			out, err := w.run(nil, "--pins", p)
			if err == nil || !strings.Contains(out, "pins") || !strings.Contains(out, "nothing built or published") {
				t.Fatalf("a malformed pins file must refuse naming it: %v\n%s", err, out)
			}
			if c := w.calls(); len(c) != 0 {
				t.Fatalf("work happened despite the malformed pins: %v", c)
			}
			if got := w.originTags(); strings.Contains(got, "v1.2.1") {
				t.Fatalf("a version was claimed: %q", got)
			}
		})
	}
}

// Only the owner repo is released here; the other repos' pins are only recorded.
func TestReleaseScriptPinsCarryTheWholeBatch(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	pin := relGit(t, w.work, "rev-parse", "HEAD")
	p := w.relPins(pin, map[string]string{"lib": strings.Repeat("0", 39) + "1"})
	out, err := w.run(nil, "--pins", p)
	if err != nil {
		t.Fatalf("a multi-repo pins file must release: %v\n%s", err, out)
	}
	body, _ := os.ReadFile(filepath.Join(w.fakeRel, "v1.2.1", ".body"))
	for _, want := range []string{
		"\n## Integration batch\n\n",
		"Released from the green integrate batch `wi_b`",
		"full-gate run is the test evidence",
		"no test gate of its own",
	} {
		if !strings.Contains(string(body), want) {
			t.Fatalf("the notes' batch section lacks %q:\n%s", want, body)
		}
	}
	if strings.Contains(string(body), "## Test gate") {
		t.Fatalf("the notes still carry a test-gate section:\n%s", body)
	}
	if strings.Contains(string(body), "Red batch") {
		t.Fatalf("the notes name red batches, which a release never follows any more:\n%s", body)
	}
}

func TestReleaseScriptRefusesCommitsNotFromAMergedPR(t *testing.T) {
	cases := []struct {
		name  string
		setup func(w *relWorld) string // returns the offending sha
		env   []string
		why   string
	}{
		{"direct commit on main", func(w *relWorld) string { return w.commitOnMain("direct", "direct push") }, nil, "no merged PR"},
		{"local merge never a PR", func(w *relWorld) string { return w.mergeOnMain("local", "l\n", "local merge", false) }, nil, "no merged PR"},
		{"closed unmerged PR test merge", func(w *relWorld) string {
			sha := w.commitOnMain("unmerged", "test merge of a closed unmerged PR")
			w.recordUnmergedPR(sha)
			return sha
		}, nil, "no merged PR has it as its merge commit"},
		// A failing gh api is a retryable lookup failure, not this refusal (TestPublishPROnlyLookupFailureIsRetryableNotAMissingPR).
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.2.0"}, nil)
			bad := c.setup(w)
			w.landPR("later", "a later PR") // a good PR after it does not launder it
			if c.env != nil {
				bad = relGit(t, w.work, "rev-parse", "HEAD")
			}
			out, err := w.runPinned(c.env)
			if err == nil {
				t.Fatalf("expected a refusal\n%s", out)
			}
			for _, want := range []string{"without a merged PR", bad, c.why, "nothing built or published"} {
				if !strings.Contains(out, want) {
					t.Errorf("refusal lacks %q\n%s", want, out)
				}
			}
			if calls := w.calls(); len(calls) != 0 {
				t.Fatalf("work happened despite the refusal: %v", calls)
			}
			if got := w.originTags(); strings.Contains(got, "v1.2.1") {
				t.Fatalf("tag cut despite the refusal: %q", got)
			}
		})
	}
}

// A squash merge leaves a one-parent commit, so the check goes by the merged-PR record and not by the commit's shape.
func TestReleaseScriptAcceptsAMergedPRSquashCommit(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	squashed := w.commitOnMain("squashed", "squashed PR")
	w.recordPR(squashed)
	out, err := w.runPinned(nil)
	if err != nil {
		t.Fatalf("a PR merged as a squash commit must pass the PR-only gate: %v\n%s", err, out)
	}
	if !strings.Contains(out, "version=v1.2.1") {
		t.Fatalf("release did not publish v1.2.1:\n%s", out)
	}
	if strings.Contains(out, "without a merged PR") {
		t.Fatalf("the gate reports no merged PR for %s:\n%s", squashed, out)
	}
	if got := w.originTags(); !strings.Contains(got, "v1.2.1") {
		t.Fatalf("origin tags = %q: want v1.2.1", got)
	}
}

// The real API yields a null merge_commit_sha. Printed as an empty field it would make awk read the timestamp as the sha and
// stop paging early.
func TestReleaseScriptPagesPastANullMergeCommitSha(t *testing.T) {
	w := newRelWorld(t, []string{"v1.2.0"}, nil)
	page2 := w.mergeOnMain("third", "third\n", "third PR", false)
	w.recordPRPage2(page2)
	w.recordClosedPRWithoutSha()
	out, err := w.runPinned(nil)
	if err != nil {
		t.Fatalf("a page ending with a null merge_commit_sha must not stop paging: %v\n%s", err, out)
	}
	if !strings.Contains(out, "version=v1.2.1") {
		t.Fatalf("release did not publish v1.2.1:\n%s", out)
	}
	if strings.Contains(out, "without a merged PR") {
		t.Fatalf("the gate reports no merged PR for page-2 merge %s:\n%s", page2, out)
	}
}

func TestReleaseScriptVerifyPROnly(t *testing.T) {
	for _, c := range []struct {
		name   string
		direct bool
		env    []string
		fail   string
	}{
		{name: "all through PRs", direct: false},
		{name: "a direct commit", direct: true, fail: "no merged PR"},
		{name: "gh api failure", env: []string{"FAKE_GH_API_FAIL=1"}, fail: "gh api failed"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.2.0"}, nil)
			if c.direct {
				w.commitOnMain("direct", "direct push")
			}
			w.landPR("third", "third change")
			relGit(t, w.work, "tag", "-a", "-m", "v1.3.0", "v1.3.0")
			relGit(t, w.work, "push", "-q", "origin", "v1.3.0")
			w.publishFake("v1.3.0", w.goodRelease("v1.3.0"))
			out, err := w.run(c.env, "--verify", "v1.3.0")
			if c.fail == "" {
				if err != nil || !strings.Contains(out, "PASS pr-only") || strings.Contains(out, "FAIL") {
					t.Fatalf("expected pass: %v\n%s", err, out)
				}
				return
			}
			ok := false
			for _, l := range strings.Split(out, "\n") {
				if strings.HasPrefix(l, "FAIL pr-only") && strings.Contains(l, c.fail) {
					ok = true
				}
			}
			if err == nil || !ok {
				t.Fatalf("expected FAIL pr-only containing %q: err=%v\n%s", c.fail, err, out)
			}
		})
	}
}

func TestReleaseScriptAllowsNamedCommitsForOneRun(t *testing.T) {
	t.Run("a named direct commit releases, audited and recorded", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		bad := w.commitOnMain("direct", "direct push")
		w.landPR("later", "a later PR")
		out, err := w.runPinned([]string{"RELEASE_ALLOW_COMMITS=" + bad})
		if err != nil || !strings.Contains(out, "version=v1.2.1") {
			t.Fatalf("a named commit must let the release through: %v\n%s", err, out)
		}
		if !strings.Contains(out, "PASS pr-only: allowed: "+bad+" (RELEASE_ALLOW_COMMITS)") {
			t.Errorf("no audit line for the named commit\n%s", out)
		}
		body, rerr := os.ReadFile(filepath.Join(w.fakeRel, "v1.2.1", ".body"))
		if rerr != nil || !strings.Contains(string(body), "## PR-only exceptions") || !strings.Contains(string(body), "- "+bad+" direct push") {
			t.Fatalf("the release notes must record the named commit: %v\n%s", rerr, body)
		}
	})
	t.Run("another unnamed direct commit still refuses", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		named := w.commitOnMain("direct", "direct push")
		other := w.commitOnMain("other", "another direct push")
		out, err := w.runPinned([]string{"RELEASE_ALLOW_COMMITS=" + named})
		if err == nil || !strings.Contains(out, "without a merged PR") || !strings.Contains(out, other) || w.originTags() != "v1.2.0" {
			t.Fatalf("the unnamed commit must still refuse: %v\n%s", err, out)
		}
	})
	t.Run("a short id refuses before any work", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		bad := w.commitOnMain("direct", "direct push")
		out, err := w.runPinned([]string{"RELEASE_ALLOW_COMMITS=" + bad[:12]})
		if err == nil || !strings.Contains(out, "is not a full commit id") || len(w.calls()) != 0 {
			t.Fatalf("a short id must refuse before any work: %v %v\n%s", err, w.calls(), out)
		}
	})
	t.Run("an id outside the range refuses", func(t *testing.T) {
		w := newRelWorld(t, []string{"v1.2.0"}, nil)
		before := relGit(t, w.work, "rev-parse", "v1.2.0^{commit}")
		out, err := w.runPinned([]string{"RELEASE_ALLOW_COMMITS=" + before})
		if err == nil || !strings.Contains(out, "no first-parent commit of") || !strings.Contains(out, before) || w.originTags() != "v1.2.0" {
			t.Fatalf("a named commit outside the range must refuse: %v\n%s", err, out)
		}
	})
}

const (
	ownerDirectEmail = "owner@example.com" // the one allowlisted author (the test sets OWNER_DIRECT_EMAILS)
	agentEmail       = "agent@example.com" // workspace / step-agent identity: never allowlisted
)

// commitOnMainAs sets the author alone: the committer, who stays t@e, is not matched.
func (w *relWorld) commitOnMainAs(email, file, msg string) string {
	w.t.Helper()
	relWrite(w.t, filepath.Join(w.work, file), msg+"\n", 0o644)
	relGit(w.t, w.work, "add", "-A")
	relGit(w.t, w.work, "commit", "-q", "--author", "Someone <"+email+">", "-m", msg)
	relGit(w.t, w.work, "push", "-q", "origin", "main")
	return relGit(w.t, w.work, "rev-parse", "HEAD")
}

// ownerDirectCases are judged by both modes; setup returns the allowlisted sha and the refused one, "" when there is none.
var ownerDirectCases = []struct {
	name  string
	setup func(w *relWorld) (owner, bad string)
	why   string
}{
	{"allowlisted direct commit", func(w *relWorld) (string, string) {
		return w.commitOnMainAs(ownerDirectEmail, "owner", "owner direct"), ""
	}, ""},
	{"allowlisted non-PR merge", func(w *relWorld) (string, string) {
		relGit(w.t, w.work, "checkout", "-q", "-b", "topic-owner")
		relWrite(w.t, filepath.Join(w.work, "ownermerge"), "m\n", 0o644)
		relGit(w.t, w.work, "add", "-A")
		relGit(w.t, w.work, "commit", "-q", "-m", "owner topic")
		relGit(w.t, w.work, "checkout", "-q", "main")
		relGit(w.t, w.work, "merge", "-q", "--no-ff", "--no-commit", "topic-owner")
		relGit(w.t, w.work, "commit", "-q", "--author", "Owner <"+ownerDirectEmail+">", "-m", "owner merge")
		relGit(w.t, w.work, "push", "-q", "origin", "main")
		return relGit(w.t, w.work, "rev-parse", "HEAD"), ""
	}, ""},
	{"agent identity direct commit", func(w *relWorld) (string, string) {
		return "", w.commitOnMainAs(agentEmail, "agent", "agent direct")
	}, "no merged PR has it as its merge commit"},
	{"other identity direct commit", func(w *relWorld) (string, string) {
		return "", w.commitOnMainAs("someone@example.com", "other", "other direct")
	}, "no merged PR has it as its merge commit"},
	{"mixed range", func(w *relWorld) (string, string) {
		o := w.commitOnMainAs(ownerDirectEmail, "owner", "owner direct")
		b := w.commitOnMainAs(agentEmail, "agent", "agent direct")
		return o, b
	}, "no merged PR has it as its merge commit"},
}

func TestReleaseScriptOwnerDirectAllowlist(t *testing.T) {
	for _, c := range ownerDirectCases {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.2.0"}, nil)
			owner, bad := c.setup(w)
			w.landPR("later", "a later PR")
			out, err := w.runPinned([]string{"OWNER_DIRECT_EMAILS=" + ownerDirectEmail})
			if owner != "" && !strings.Contains(out, "PASS pr-only: owner-direct: "+owner+" "+ownerDirectEmail+"\n") {
				t.Errorf("no owner-direct audit line for %s\n%s", owner, out)
			}
			if bad == "" {
				if err != nil || !strings.Contains(out, "version=v1.2.1") {
					t.Fatalf("expected a release: %v\n%s", err, out)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected a refusal\n%s", out)
			}
			for _, want := range []string{"without a merged PR", bad + " (" + c.why + ")", "nothing built or published"} {
				if !strings.Contains(out, want) {
					t.Errorf("refusal lacks %q\n%s", want, out)
				}
			}
			if owner != "" && strings.Contains(out, owner+" (") {
				t.Errorf("allowlisted %s listed among the refused commits\n%s", owner, out)
			}
			if calls := w.calls(); len(calls) != 0 {
				t.Fatalf("work happened despite the refusal: %v", calls)
			}
			if got := w.originTags(); strings.Contains(got, "v1.2.1") {
				t.Fatalf("tag cut despite the refusal: %q", got)
			}
		})
	}
}

func TestReleaseScriptVerifyOwnerDirectAllowlist(t *testing.T) {
	for _, c := range ownerDirectCases {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, []string{"v1.2.0"}, nil)
			owner, bad := c.setup(w)
			w.landPR("third", "third change")
			relGit(t, w.work, "tag", "-a", "-m", "v1.3.0", "v1.3.0")
			relGit(t, w.work, "push", "-q", "origin", "v1.3.0")
			w.publishFake("v1.3.0", w.goodRelease("v1.3.0"))
			out, err := w.run([]string{"OWNER_DIRECT_EMAILS=" + ownerDirectEmail}, "--verify", "v1.3.0")
			if owner != "" && !strings.Contains(out, "PASS pr-only: owner-direct: "+owner+" "+ownerDirectEmail+"\n") {
				t.Errorf("no owner-direct audit line for %s\n%s", owner, out)
			}
			if bad == "" {
				if err != nil || strings.Contains(out, "FAIL") {
					t.Fatalf("expected pass: %v\n%s", err, out)
				}
				return
			}
			ok := false
			for _, l := range strings.Split(out, "\n") {
				if strings.HasPrefix(l, "FAIL pr-only") && strings.Contains(l, bad+" ("+c.why+")") {
					ok = true
				}
			}
			if err == nil || !ok {
				t.Fatalf("expected FAIL pr-only naming %s: err=%v\n%s", bad, err, out)
			}
		})
	}
}

func TestReleaseScriptPlainPatchBump(t *testing.T) {
	for _, c := range []struct {
		name   string
		origin []string
		want   string
	}{
		{"a public v0.1 floor patch-bumps", []string{"v0.0.1", "v0.1.0"}, "v0.1.1"},
		{"a v0.2.x floor patch-bumps", []string{"v0.0.1", "v0.1.0", "v0.2.0", "v0.2.4"}, "v0.2.5"},
		{"a v0.3.0 on origin is the floor", []string{"v0.2.0", "v0.2.4", "v0.3.0"}, "v0.3.1"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, c.origin, nil)
			out, err := w.runPinned(nil)
			if err != nil || !strings.Contains(out, "version="+c.want+"\n") {
				t.Fatalf("want version %s: %v\n%s", c.want, err, out)
			}
			vout, verr := w.run(nil, "--verify", c.want)
			if verr != nil || strings.Contains(vout, "FAIL") {
				t.Fatalf("--verify %s of the fresh release must pass: %v\n%s", c.want, verr, vout)
			}
		})
	}
	for _, c := range []struct {
		name   string
		origin []string
		tag    string
	}{
		{"v0.2.0 is refused once v0.2.2 exists", []string{"v0.2.0", "v0.2.2"}, "v0.2.0"},
		{"v0.2.5 is refused once v0.3.0 exists", []string{"v0.2.0", "v0.2.4", "v0.3.0"}, "v0.2.5"},
		{"v0.2.0 is refused below a v2.20.22 tag", []string{"v2.20.22", "v0.2.0"}, "v0.2.0"},
	} {
		t.Run(c.name, func(t *testing.T) {
			w := newRelWorld(t, c.origin, nil)
			w.publishFake(c.tag, w.goodRelease(c.tag))
			vout, verr := w.run(nil, "--verify", c.tag)
			if verr == nil || !strings.Contains(vout, "FAIL monotonic: "+c.tag+" is not strictly greater") {
				t.Fatalf("an older target must fail --verify: %v\n%s", verr, vout)
			}
		})
	}
}

// relSuffixWorld is an internal line whose main was replaced by a public repository's tree: the replacement commit has the
// public v0.2.0 as its first parent and the old internal main as its second. The old v0.2.x tags stay on the old history,
// so the public v0.2.0 and the internal one name different commits.
type relSuffixWorld struct {
	*relWorld
	upstream string // the public bare repository
	pub      string // a clone of it: where the public side commits and tags
	oldTip   string // the commit every old v0.2.x tag points at
}

func relOldLineTags() []string {
	var tags []string
	for i := 0; i <= 12; i++ {
		tags = append(tags, fmt.Sprintf("v0.2.%d", i))
	}
	return tags
}

func newRelSuffixWorld(t *testing.T, conf func(upstream string) string) *relSuffixWorld {
	t.Helper()
	w := &relSuffixWorld{relWorld: newRelWorld(t, relOldLineTags(), nil)}
	w.oldTip = relGit(t, w.work, "rev-list", "-n", "1", "v0.2.0")
	oldMain := relGit(t, w.work, "rev-parse", "HEAD")
	w.upstream = filepath.Join(w.root, "upstream.git")
	w.pub = filepath.Join(w.root, "pub")
	relGit(t, w.root, "init", "-q", "--bare", "-b", "main", w.upstream)
	relGit(t, w.work, "checkout", "-q", "--orphan", "public-tmp")
	relWrite(t, filepath.Join(w.work, "README"), "public v0.2.0\n", 0o644)
	relGit(t, w.work, "add", "-A")
	relGit(t, w.work, "commit", "-q", "-m", "public v0.2.0")
	relGit(t, w.work, "push", "-q", w.upstream, "public-tmp:main")
	relGit(t, w.work, "checkout", "-q", "main")
	relGit(t, w.work, "branch", "-q", "-D", "public-tmp")
	relGit(t, w.root, "clone", "-q", w.upstream, w.pub)
	relGit(t, w.pub, "tag", "-a", "-m", "v0.2.0", "v0.2.0")
	relGit(t, w.pub, "push", "-q", "origin", "v0.2.0")
	pub0 := relGit(t, w.pub, "rev-parse", "HEAD")
	w.recordPR(pub0)
	// The replacement commit: the public tree with two parents.
	relGit(t, w.work, "fetch", "-q", "--no-tags", w.upstream, "main")
	repl := relGit(t, w.work, "commit-tree", pub0+"^{tree}", "-p", pub0, "-p", oldMain, "-m", "replace main with the public v0.2.0 tree")
	relGit(t, w.work, "merge", "-q", "--ff-only", repl)
	relGit(t, w.work, "push", "-q", "origin", "main")
	w.recordPR(repl)
	if conf != nil {
		w.mergeOnMain(".polyforge/release.conf", conf(w.upstream), "internal layer: release suffix", true)
	} else {
		w.landPR("internal-layer.txt", "internal layer")
	}
	return w
}

func (w *relSuffixWorld) absorbPublic(tag string) {
	w.t.Helper()
	relWrite(w.t, filepath.Join(w.pub, "public-"+tag), tag+"\n", 0o644)
	relGit(w.t, w.pub, "add", "-A")
	relGit(w.t, w.pub, "commit", "-q", "-m", "public "+tag)
	relGit(w.t, w.pub, "tag", "-a", "-m", tag, tag)
	relGit(w.t, w.pub, "push", "-q", "origin", "main", tag)
	relGit(w.t, w.work, "fetch", "-q", "--no-tags", w.upstream, "main")
	relGit(w.t, w.work, "merge", "-q", "--no-ff", "-m", "Merge pull request from public "+tag, "FETCH_HEAD")
	relGit(w.t, w.work, "push", "-q", "origin", "main")
	w.recordPR(relGit(w.t, w.work, "rev-parse", "HEAD"))
}

func (w *relSuffixWorld) tagOn(tag, rev string) {
	w.t.Helper()
	relGit(w.t, w.work, "tag", "-a", "-m", tag, tag, rev)
	relGit(w.t, w.work, "push", "-q", "origin", tag)
}

func (w *relSuffixWorld) assertOldTagsUntouched(out string) {
	w.t.Helper()
	for _, bad := range []string{"already exists", "would clobber", "[rejected]"} {
		if strings.Contains(out, bad) {
			w.t.Errorf("AC2 row 4: the run reports a tag conflict (%q):\n%s", bad, out)
		}
	}
	for _, tg := range relOldLineTags() {
		for _, dir := range []string{w.work, w.origin} {
			if got := relGit(w.t, dir, "rev-list", "-n", "1", tg); got != w.oldTip {
				w.t.Errorf("AC2 row 4: %s in %s moved to %s (want the old internal %s)", tg, dir, got, w.oldTip)
			}
		}
	}
}

func relSuffixConf(name string) func(string) string {
	return func(upstream string) string { return "suffix=" + name + "\nupstream=" + upstream + "\n" }
}

// With .polyforge/release.conf the version is vX.Y.Z-<suffix>.N: X.Y.Z is the highest upstream tag in HEAD's history, N the
// next number on origin for that base. The old same-named tags on other commits must neither change it nor conflict.
func TestReleaseScriptSuffixVersion(t *testing.T) {
	t.Run("row 1: first suffixed release of the public v0.2.0", func(t *testing.T) {
		w := newRelSuffixWorld(t, relSuffixConf("fork"))
		head := relGit(t, w.work, "rev-parse", "HEAD")
		out, err := w.runPinned(nil)
		if err != nil || !strings.Contains(out, "version=v0.2.0-fork.1\n") {
			t.Fatalf("want version v0.2.0-fork.1: %v\n%s", err, out)
		}
		if got := relGit(t, w.origin, "rev-list", "-n", "1", "v0.2.0-fork.1"); got != head {
			t.Fatalf("v0.2.0-fork.1 on origin points at %s, want HEAD %s", got, head)
		}
		w.assertOldTagsUntouched(out)
		// The absorption point bounds the first suffixed release's notes; the replaced internal history stays out of them.
		body, nerr := os.ReadFile(filepath.Join(w.fakeRel, "v0.2.0-fork.1", ".body"))
		if nerr != nil || !strings.Contains(string(body), "replace main with the public v0.2.0 tree") ||
			!strings.Contains(string(body), "internal layer: release suffix") {
			t.Fatalf("the notes of the first suffixed release must list the absorption's descendants: %v\n%s", nerr, body)
		}
		if strings.Contains(string(body), "second change") || strings.Contains(string(body), "topic-second") {
			t.Fatalf("the notes of the first suffixed release must not list the pre-absorption history:\n%s", body)
		}
		vout, verr := w.run(nil, "--verify", "v0.2.0-fork.1")
		if verr != nil || strings.Contains(vout, "FAIL") ||
			!strings.Contains(vout, "since v0.2.0 came through a merged PR") {
			t.Fatalf("case 7: --verify v0.2.0-fork.1 must pass against the public v0.2.0: %v\n%s", verr, vout)
		}
	})

	t.Run("row 2: the next number of the same base", func(t *testing.T) {
		w := newRelSuffixWorld(t, relSuffixConf("fork"))
		w.tagOn("v0.2.0-fork.3", "HEAD^1")
		out, err := w.runPinned(nil)
		if err != nil || !strings.Contains(out, "version=v0.2.0-fork.4\n") {
			t.Fatalf("want version v0.2.0-fork.4: %v\n%s", err, out)
		}
		w.assertOldTagsUntouched(out)
	})

	t.Run("row 3: an absorbed public release opens its base at 1", func(t *testing.T) {
		w := newRelSuffixWorld(t, relSuffixConf("fork"))
		w.tagOn("v0.2.0-fork.4", "HEAD")
		w.absorbPublic("v0.2.1")
		out, err := w.runPinned(nil)
		if err != nil || !strings.Contains(out, "version=v0.2.1-fork.1\n") {
			t.Fatalf("want version v0.2.1-fork.1: %v\n%s", err, out)
		}
		w.assertOldTagsUntouched(out)
		// Between the line's own versions the absorption point no more limits the range.
		body, nerr := os.ReadFile(filepath.Join(w.fakeRel, "v0.2.1-fork.1", ".body"))
		if nerr != nil || !strings.Contains(string(body), "public v0.2.1") ||
			strings.Contains(string(body), "second change") {
			t.Fatalf("the notes between the line's own versions must keep the whole range: %v\n%s", nerr, body)
		}
		vout, verr := w.run(nil, "--verify", "v0.2.1-fork.1")
		if verr != nil || strings.Contains(vout, "FAIL") ||
			!strings.Contains(vout, "since v0.2.0-fork.4 came through a merged PR") {
			t.Fatalf("case 7: --verify v0.2.1-fork.1 must pass against v0.2.0-fork.4: %v\n%s", verr, vout)
		}
	})

	t.Run("case 5: no configuration keeps the plain version", func(t *testing.T) {
		w := newRelSuffixWorld(t, nil)
		out, err := w.runPinned(nil)
		if err != nil || !strings.Contains(out, "version=v0.2.13\n") {
			t.Fatalf("want version v0.2.13: %v\n%s", err, out)
		}
	})

	t.Run("case 6: a claimed suffixed version is resumed", func(t *testing.T) {
		w := newRelSuffixWorld(t, relSuffixConf("fork"))
		if out, err := w.runPinned([]string{"FAKE_PUSH_FAIL=1"}); err == nil || !strings.Contains(out, "FAILED AFTER v0.2.0-fork.1 WAS CLAIMED") {
			t.Fatalf("setup: the first run must fail after claiming v0.2.0-fork.1: %v\n%s", err, out)
		}
		out, err := w.runPinned([]string{"FAKE_REGISTRY_MISSING=1"})
		if err != nil || !strings.Contains(out, "resuming v0.2.0-fork.1") || !strings.Contains(out, "version=v0.2.0-fork.1\n") {
			t.Fatalf("the re-run must resume v0.2.0-fork.1: %v\n%s", err, out)
		}
		if got := relGit(t, w.origin, "tag", "-l", "v0.2.0-fork.*"); got != "v0.2.0-fork.1" {
			t.Fatalf("suffixed tags on origin = %q, want only v0.2.0-fork.1", got)
		}
		w.assertOldTagsUntouched(out)
	})

	t.Run("case 8: another configured name", func(t *testing.T) {
		w := newRelSuffixWorld(t, relSuffixConf("other"))
		out, err := w.runPinned(nil)
		if err != nil || !strings.Contains(out, "version=v0.2.0-other.1\n") {
			t.Fatalf("want version v0.2.0-other.1: %v\n%s", err, out)
		}
	})

	t.Run("a malformed name refuses", func(t *testing.T) {
		w := newRelSuffixWorld(t, relSuffixConf("fork.1"))
		out, err := w.runPinned(nil)
		if err == nil || !strings.Contains(out, "suffix") {
			t.Fatalf("want a refusal naming the suffix: %v\n%s", err, out)
		}
		if c := w.calls(); len(c) != 0 {
			t.Fatalf("work happened before the refusal: %v", c)
		}
	})
}
