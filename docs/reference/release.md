# Release, build and test

How a release is cut, what the build and test surface is, and where each
authority lives. The [concepts page](../concepts.md) defines the terms
(bundle, lane, gate); the unattended-mode policy that releases never
merge unattended is there too.

## Release flow

The platform ships with zero release-specific code in its engine: a
release is a work item filed against the project-agnostic `release`
workflow bundle (`workflows/release/`), and the delivery lanes
(`develop`, `micro`) never release or deploy. Trigger it by filing a release work item (`pf file --bundle
release ...`, or ask the routing skill: "release" / "deploy" /
"发版" files that work item). If the goal names a bump (`major`, `minor`,
`patch`) it is passed verbatim to the repo's procedure; otherwise the
repo default applies.

The bundle runs three gate steps — `release` (the project's most recent
green integrate batch resolved by the lane's own command and refused with
named codes before any version is claimed when there is none —
`PF-RELEASE-NO_GREEN_BATCH`; the procedure runs as `.polyforge/release.sh
[bump] --pins <file>`, after the deploy procedure's read-only
`.polyforge/deploy.sh --preflight` when the project has one and, on a first
run, a read of the README, install and upgrade docs against the changes since
the previous release tag — a mismatch is a question to the owner, never an
edit), an independent `verify`
(`release.sh --verify <version>`; only a pass writes the version
`deploy` reads) and `deploy` (`.polyforge/deploy.sh <version> --confirm
<version>`; a project without `deploy.sh` releases without deploying).
A failure terminates the work item: published tags, releases and images
are immutable, so there is no rewind into a re-release. A claimed version
is never burned, though: when the green batch's pinned commit already
carries exactly one release tag `V` - an earlier attempt or work item that
died after its claim, a release whose deploy failed, a hand release,
whoever claimed it - the `release` step resumes `V` instead of refusing
it. A complete `V` (`release.sh --verify V` passes) is adopted without
running the procedure: the release record carries `resumed: true` and
`notes=<location>` = the published release page URL, which `verify`
checks, and `verify` audits it again. A partial `V` runs the procedure,
which resumes it (`release.sh`: what is published is checked and kept,
only what is missing is published - no second version of one pinned commit
is ever cut). `verify` accepts `V` in the pre-release tag list only for a
resumed release. Two release tags on the owner pin, a release tag that
appeared on another commit after the pre-release list was recorded, a
batch pin no longer on the default branch or a batch that names no commit
for the owner repo refuse at the lane's own resolver, before the
procedure runs - `PF-RELEASE-ALREADY_RELEASED`,
`PF-RELEASE-PIN_OFF_DEFAULT`, `PF-RELEASE-UNPINNED_OWNER` - and a
procedure that cannot resume ends `PF-RELEASE-INCOMPLETE`. A project whose
procedure declares no `--pins` in its `--help` is refused
`PF-RELEASE-PROCEDURE_CONTRACT` before it runs (see
[upgrade](../upgrade.md)). Two halves take effect at
different times, and the change carries its own transition: the procedure
contract (`--pins`) acts from the merge on — a script that requires
`--pins` refuses a run without it immediately — while the step text that
HANDS the pins (the resolver, the pinned checkout, the refusals) reaches a
work machine only with its next daemon install (`pf daemon ensure` sets a
daemon's lanes from `<data-dir>/release/current/workflows`, the installed
release's copy). Between the merge and the first release cut with the new
script, a daemon still running the old lane text calls the procedure
without `--pins` — from the origin head, per its old text — and the new
script refuses (`--pins <file> is required`), nothing built or published:
the lane cannot cut that first version, by design (never a silent branch-head
release). The release that ships the new convention is therefore cut by
hand: take the project's most recent green integrate batch (its record's
`main`, through the aihub), write the pins file
`{"batch": "<id>", "repos": {"<repo>": "<sha>", ...}}`, sit the owner repo
at its pinned commit and run
`.polyforge/release.sh [patch] --pins <pins file>` yourself; once that
release is installed on the daemon, its lane text runs the resolver and
the lane releases on its own. The
step-by-step checks and failure codes are in
[workflows/release/README.md](../../workflows/release/README.md)
and its steps.

How the lane runs the procedures: each
step's own agent runs its procedure itself — in the owner repo, inside one
tool call, under the daemon's command PATH (the step's own `PATH`: the
`[daemon] command_path` the daemon's own in-process commands run under,
its own PATH when unset), the output teed into the capsule
(`artifacts/release.log`, `artifacts/deploy.log`); the step's report is
what the procedure printed, and the next step
re-derives everything from the remote. What an operator sees: the
`release` step declares `resources: { admission: heavy }` and
`budget: { wall_minutes: 135, tool_minutes: 120 }`, so its dispatch takes a
heavy-run admission slot — the queue the daemon's verification runs wait
in, `[daemon] max_concurrent_bars` — before its process starts and holds it
until the process is gone: **a release waits for running verifications**
(the work item shows `verify_queued`, "heavy-run slots full", like a queued
verification) and no verification starts beside the procedure; and it runs
under a 120-minute tool window (`PF_TOOL_WINDOW_MS`; a claude step's Bash
default timeout equals it), sized for a procedure that builds, audits and
publishes (the batch's own full-gate run is the test evidence; the
procedure runs none), inside a 135-minute wall (T = 405 minutes across
its dispatches).
`deploy` likewise holds the heavy admission under a 60-minute window (one run may deploy several targets);
`verify` declares a 30-minute wall and no resources. Downstream verifies
upstream: `verify` first checks that `release-record.json` parses and names
the version and its commit, `deploy` that `verified-version.json`'s version
equals the one the release script's result file names (never a version
copied out of a `handoff.md` body) — each skill's read-and-verify-first
section says what to check, and a check that does not hold is the gate's
FAIL. `deploy` hands off `done` (an earlier `defer`, for a project with
no deploy procedure, is `done` with the reason in its body). `release`
and `deploy` name `model_tier: mid`; the lane's tiers are placeholders, so
their models come from the workspace yaml (`steps.<project>.<step-id>.models`,
then `tiers.<project>.mid.models`) or the project default ([config](config.md),
"Tiers"). `verify` names no tier: it runs on its step key or the project
default, the strong model.
No gate of the lane is waivable (`waivable: false`) and none declares
`on_fail`: a FAIL ends the work item, and a `waive` hand-off is refused. A step process killed mid-procedure (a daemon stop, kill -9) takes
the procedure with it; the step's next dispatch reads what was published
and resumes the claimed version.

A failed `deploy` ends the work item failed with production on the old
version (rolled back, or refused before touching it). Redeploy the
already-verified version by running `.polyforge/deploy.sh <version>
--confirm <version>` directly (a human or an agent), or file the release
work item again: its `release` step adopts the complete release, `verify`
audits it and `deploy` deploys it - no duplicate version is cut.

Per-repo procedure contract (the repo owns the procedure; the bundle
only dispatches):

- `.polyforge/release.sh [bump] --pins <file>` releases the green
  integrate batch's pinned commit of this repo (the pins file is the
  batch's whole group, `{batch, repos: {<name>: <sha>}}`; the clone must
  sit at its repo's pin, and the pin must be on the origin default
  branch's history - a pinned commit the branch has moved past still
  releases; its `--help` output declares `--pins`, and a script whose
  `--help` does not is refused by the lane with
  `PF-RELEASE-PROCEDURE_CONTRACT`), exits non-zero on any failure, and
  prints `version=<tag>`, `commit=<sha>`, `notes=<location>` lines at the
  end.
- `.polyforge/release.sh --verify <version>` is a read-only audit of a
  published release (format, ordering, artifacts, integrity); exit 0
  only if all pass.
- `.polyforge/deploy.sh <version> --confirm <version>` deploys exactly
  that version; production ends on it or rolled back, rollback exits
  non-zero.

This repository's own procedures are the authority for everything they
do — the version scheme, the PR-only check, the test gate, the
artifacts, the deploy lock, backups, the upgrade-SQL switch window,
automatic rollback and the machine preconditions: read the header
comments of [.polyforge/release.sh](../../.polyforge/release.sh) and
[.polyforge/deploy.sh](../../.polyforge/deploy.sh). In short:
`release.sh` (vX.Y.Z, or vX.Y.Z-<name>.N with the suffix configuration
below; patch bumps only — no argument means `patch`;
`minor`/`major` are refused, a middle-number jump needs an explicit
owner ruling; the one named exception is the version-line cutover: a
`v2.20.x` floor, or the existing public `v0.1.x` floor, releases exactly
`v0.2.0`, the unified product line's first tag, after which the floor is
 the highest tag of the unified line (`v0.2.x`, `v0.3.x`, …: major 0,
minor ≥ 2 — a `v0.3.0` on origin moves it past every `v0.2.x`) and
`--verify` judges such a tag inside that line, taking the highest
`v2.20.x` tag (public `v0.1.x` when no retired internal tag exists) as
`v0.2.0`'s previous release; every other version compare
of the product ranks the unified line above the whole retired line:
`tools/install.sh` accepts any unified-line release over an installed
`v2.20.x` pf, `deploy.sh` treats a running `v2.20.x` → a `v0.2.x` or
`v0.3.x` target as an upgrade (and `v0.3.0` above every `v0.2.x`), the
AIHub's unsigned-heartbeat gate counts such a daemon as at or after the
signing release `v2.20.8`, and Pi Web's pf capability floors count such
a pf as newer than every `2.20.x` floor;
it is all transition code, deleted together once no `v2.20.x` release is
the current line anywhere — every other downgrade stays refused) is the one release entry for every artifact of a tag: it
publishes the six payload assets — `pf-linux-amd64`, `pf-darwin-arm64`,
`pf-darwin-amd64`, `aihub-image.digest`, `workstation-image.digest` and the
Pi Web package `silgrid-pi-web-<tag>.tgz` — plus `SHA256SUMS` covering those
six and `release-manifest.json` (the tag, the commit, every payload with
its sha256 and the aihub-first ordering statement), and two images:
`ghcr.io/silgrid/polyforge-aihub:<tag>`, built from the linux `pf` binary with the
entrypoint `pf aihub` (the image stays linux/amd64-only; another
deployment names its own package with `RELEASE_IMAGE`, and `deploy.sh`
with `GHCR_IMAGE`), and the workstation image
`ghcr.io/silgrid/polyforge-workstation:<tag>` (polyforge#86) — built with
buildx for linux/amd64 AND linux/arm64 in one pass, its multi-arch index
built before the version is claimed and only pushed after it, its index
digest published as `workstation-image.digest`. The public channel pushes
the default repository above with the plain immutable version tag; a
suffixed (internal) line must name its own workstation repository
explicitly with `RELEASE_WORKSTATION_IMAGE` — unset, the release refuses
before any work — and pushes `vX.Y.Z-<name>.N` there (private: a group
member logs in with a `read:packages` token). The preflight checks buildx
and the builder's platforms (arm64 needs the binfmt handlers registered or
a native arm64 builder), and a fresh release refuses when either image's
tag already exists in its package; a resume keeps the image that is
already in the registry and publishes only the missing one, per image. GHCR creates the package on its first push, and a new
package is private: once, an owner of the organization makes it public
(the package's settings, "Danger Zone", "Change visibility", Public) so
the image pulls without a login — `release.sh --verify` proves it for the
workstation image with an anonymous read (an empty `DOCKER_CONFIG`), and
checks that its index carries both platforms. A fresh release (not a resume) refuses
before any build or claim when its image tag already exists in the
package, so it never pushes over another build's image. Pi Web
(`pi-web/`, its own MIT npm package) is packed by the same entry from the
released commit's tree: `npm ci`, `npm run build` with
`PI_WEB_RELEASE_VERSION=<tag>`, the tag's version stamped into the packed
metadata after the build and before `npm pack` — `pi-web/package.json` on
`main` keeps its development value, so the tag is the only version
source and there is no second version line. The aihub image and the pf
binaries are published with the tag before `tools/install.sh` can consume
the release (aihub first); `release.sh --verify` checks the exact asset
set, `SHA256SUMS`, the manifest and the packed Pi Web version. Before
anything is built, `release.sh` checks the workflow contract against the
previous release: while `internal/common/workflow/contract-pending.md`
registers an incompatible change and `ContractVersion` is still the
previous release's, it refuses and names the bump to make; a bump releases
only by one and with the list emptied; an empty list needs no bump and no
drain ([workflow contract](workflow-contract.md), "Versions and the
drain"). A previous release whose tree carries no workflow contract (no
`internal/common/workflow/contract.go`, or one without a `ContractVersion`
line) makes the release the first with one: it must declare
`ContractVersion` 1 with an empty list, else it refuses. There is one
binary, `pf`: the server runs as `pf aihub`, the work machine as the CLI
plus `pf daemon`. The same tag is the same build for both roles, but
promoting the server and upgrading work machines stay separate, manual
decisions — a tag that changes only the daemon does not require the
server to follow; an upgrade order is needed only for a tag that changes
the daemon↔aihub wire contract. `deploy.sh` promotes that image onto the
aihub service host with seconds of downtime (no startup auto-migration,
see [upgrade.md](../upgrade.md)), reading the new server's version with
`pf aihub -version`. Deploying a work machine is re-running
`tools/install.sh` ([install](../install.md)).

`deploy.sh` is component-aware behind that one entry:
`.polyforge/deploy.sh <version> --confirm <version> [--component
aihub|pi-web]`, reachable by the release workflow's deploy step and a human
operator (both need the confirmation). `--component` defaults to `aihub`,
so every invocation without it keeps its meaning: the AIHub path above,
unchanged. `--component pi-web` deploys the Pi Web service on the machine
it runs on: it drives the package's own channel `pi-web/deploy-piweb.sh`
with `PIWEB_INSTALL_REPO` (the release repository, `GH_REPO`) and
`PIWEB_INSTALL_VERSION=<version>` — the release's `silgrid-pi-web-<tag>.tgz`
is downloaded, checksum-verified, installed and the tmux service swapped and
probed — and runs no AIHub step at all (no AIHub preflight or variable, no
ssh, docker, compose, SQL, backup or AIHub health probe). It reports
`previous_version=`, `version=` and `state=deployed`, `not_changed` (failed
before the service swap) or `changed`; `--dry-run` prints the plan and
changes nothing (it does not download; the read-only integrity check of a
release's assets, the Pi Web tarball included, is `release.sh --verify
<tag>`). A Pi Web-only change publishes the unified release but need
not redeploy AIHub.

The deploy configuration follows the work item's Cell: the daemon gives
every step process its Cell's facts — `PF_CELL` (the Cell's name),
`PF_CELL_SERVER` (that Cell's server) and `PF_DEPLOY_ENV` (the deploy
configuration file its deploys read: `deploy.env` for the default Cell,
`deploy-<profile>.env` for a named one, in the Host configuration
directory) — and `deploy.sh` reads that file when it is set, refusing,
before any work and both components alike, when it does not exist — a Cell
never falls back to another Cell's configuration — and checks, before
any network work, that the merged `AIHUB_HOST` names that Cell's server
(`ssh -G` resolves an alias locally), refusing with both values otherwise;
`--dry-run` and `--preflight` run the same check. A run without the Cell
facts (a human operator) skips the target check and says so.

One release work item deploys every deploy target of the machine
(polyforge#76). The daemon also gives every step process every serving
Cell's facts — `PF_CELL_TARGETS`, one line per Cell: its profile, its
server and its deploy configuration file — and every Cell whose deploy
configuration file exists is one deploy target; a Cell without one (a
client only) is not. With fewer than two targets the run is the
single-target one above, unchanged. With two or more, `deploy.sh
--component aihub` checks before any network work — a real deploy,
`--dry-run` and `--preflight` alike, the preflight naming every target
first: the work item's Cell must be one of the targets; every target's
configuration (the merged `AIHUB_HOST`) must point at its own Cell's
server; no two targets may back up into the same `BACKUP_ROOT` — each
refusal naming both sides. Then it deploys the work item's Cell first, the
rest by name, each target in one clean subprocess that reads only its own
Cell's configuration. The first failure stops the walk: the later targets
are `not_attempted`, a target that already succeeded is never rolled back,
and the exit code is the failed target's. Each target prints one line
`target: <profile> status=<status> exit=<code> server=<server>` (status
`deployed`, `already_deployed` — it ran the version already and was
skipped —, `ok` for a `--dry-run` or `--preflight`, `rolled_back`,
`rollback_failed`, `not_changed` or `not_attempted`) and the last line is
`targets: <profile>=<status> ...`. The release lane's deploy step copies
every `target:` line and that last line into its hand-off; a run that
left some targets serving the version (`deployed` or `already_deployed`)
before a failed one is production state `partial`, still a
failure. Every run, one target or several, refuses a target running a
foreign version line — a running version with a pre-release suffix this
repo has no tag for (another fork's build): its schema and rollback are
unknown here, so it is handled by hand (`not_changed`). `--component
pi-web` has no targets and is unchanged.

Both procedures check their machine before anything is published.
`release.sh` runs a preflight after computing the version and before its
checks — the tools (python3 among them, always: the green batch's pins
file is parsed with it), the node major against `.nvmrc`, and the
`ghcr.io` push credential (docker logs in with gh's token when that token
carries `write:packages`, replacing a stale stored login) — and reports
every problem in one message. The tools cover the default dependency
audit too (polyforge#113): python3 for the scope engine that reports the
audit command, and go and govulncheck when the repository root carries a
go.mod
(the audit's `--go` surface runs on the release host, after the build) —
so a missing tool is a preflight problem, never a red audit after the
test gate and the build. `deploy.sh --preflight [--component aihub|pi-web]`
takes no version and changes nothing: the required variables, the local
tools, gh's login, ssh `BatchMode` to `AIHUB_HOST`, the server tools,
docker compose and the running container, every problem in one message;
the release workflow's `release` step runs it before releasing.
Both procedures refuse, before any work, a GitHub repository that is not
the one the checkout's remote names (url and pushurl): `release.sh` with
`RELEASE_GH_REPO` (default `silgrid/polyforge`), `deploy.sh` with
`GH_REPO` (same default). A remote that is not a github.com URL refuses
unless `RELEASE_REMOTE_IS` / `DEPLOY_REMOTE_IS` states the repository. A
resumed release re-reads the GitHub release and the registry right before
each publish action and refuses, with nothing more pushed, if either
changed since its first read.

The version-line cutover on the aihub component: with a `v2.20.x` server
running, a `v0.2.x` or `v0.3.x` target is an upgrade, not a downgrade — no `--force`,
and its upgrade-SQL plan is the `deploy/sql/<tag>` dirs in (running,
target] by the line-aware rank, i.e. only the unified line's dirs, never the
retired `v2.4.0`…`v2.20.x` dirs below the running version. An ordinary
downgrade (`v0.3.0` → `v0.2.4`, `v0.2.2` → `v0.2.0`, `v2.20.22` → `v0.1.9`) still needs
`--force` and is still refused across a schema change. A
`deploy/sql/<version>` dir runs only when the target tag is that version
or later: a pre-release target (`v0.3.0-dev.N`) sorts below `v0.3.0`, so
it would skip `deploy/sql/v0.3.0` — deploy the AIHub at the release tag.

A suffixed release version `vX.Y.Z-<name>.N` is ordered by SemVer 2.0
precedence wherever the product compares versions — `tools/install.sh`'s
downgrade refusal, `deploy.sh`'s upgrade/downgrade check and its
upgrade-SQL plan, the AIHub's unsigned-heartbeat gate and Pi Web's pf
capability floors: the core numerically (with the line-aware rank above),
then a pre-release below its core release, pre-release identifiers one by
one (numeric ones as numbers and below alphanumeric ones, alphanumeric ones
in ASCII order, a shorter prefix first). So `v0.2.0-<name>.9` →
`v0.2.0-<name>.10` → `v0.2.1-<name>.1` are upgrades, `v0.2.0-<name>.2` →
`v0.2.0-<name>.1` and `v0.2.12` → `v0.2.0-<name>.1` are downgrades, and
`deploy.sh`'s SQL plan for (running, target] follows the same order. A
running version that is not a release tag (`dev`) has nothing to compare:
the installer installs over it, while `deploy.sh` still refuses when it
cannot read a release tag from the running aihub.

`release.sh` cuts such a version only in a repository that carries the
optional `.polyforge/release.conf` (`suffix=<name>`, one alphanumeric
identifier starting with a letter; `upstream=<the public repository's git
URL or path>`); without the file it releases exactly as above. With it,
the version is `vX.Y.Z-<name>.N`: `vX.Y.Z` is the highest `vX.Y.Z` tag of
`upstream` (`git ls-remote`) whose commit is in HEAD's history, `N` is one
more than the highest `N` of `vX.Y.Z-<name>.N` on origin (1 when there is
none). Plain `vX.Y.Z` tags on origin — an older line, possibly with the
same names as public releases on other commits — are never read, and no
upstream tag is fetched into the local tags, so they neither change the
version nor conflict with it. The previous release (the PR-only and
contract checks, the generated notes) is the highest `-<name>.N` tag below
the version on origin, else the public base tag, each at the commit its own
`ls-remote` reports; resume and `--verify` judge the same shape the same
way, and the version-line cutover does not apply. The name lives only in
that file: the procedure names none. The generated notes of the line's
first release (whose previous release is the public base tag) list only
the absorption's descendants (`git log --ancestry-path`): the history
before that point belongs to no version of this line; between the line's
own versions the plain range stands, unchanged.

```
 RELEASE: a work item on the `release` bundle (no platform release code)
 +-----------------------------------------------------------+
 | release (.polyforge/release.sh) -> verify (fresh judge,   |
 | release.sh --verify) -> deploy (.polyforge/deploy.sh)     |
 +----------------------------+----------------------------+
                              |
                              v
               mono-repo git tag (single semver per tag)
                              |
                              v
     GitHub release: pf-linux-amd64, pf-darwin-arm64,
     pf-darwin-amd64, aihub-image.digest,
     workstation-image.digest, silgrid-pi-web-<tag>.tgz,
     SHA256SUMS, release-manifest.json
                              |  +  ghcr.io aihub image <tag> (linux/amd64,
                              |     pf, entrypoint `pf aihub`)
                              |  +  workstation image <tag> (linux/amd64
                              |     and linux/arm64, one buildx index)
                              v
 DEPLOYMENT: `deploy.sh` for the aihub host; re-run `tools/install.sh` on work machines
 +-----------------------------------------------------------+
 |  fetch+verify -> refuse if jobs run -> stop -> swap -> ensure    |
 +-----------------------------------------------------------+
```

## The development channel (`--dev`)

`tools/install.sh --dev` is the channel beside the formal release
(polyforge#136): a work machine takes the latest green tag (see "Green
tags" below), builds pf locally from that commit — through the Makefile's
`make dev-build` entry, the one build path the installer calls — and
installs
`v<next patch of the latest release tag>-dev.<N>` — `N` the
first-parent commit count release-tag..green-commit, stable because main
only fast-forwards — and nothing is published: no release, no asset, no
push. The two AIHubs do not follow it, and the AIHub-side preflight is
graded (polyforge#188): a green commit whose release-tag..green diff
touches a path of `tools/aihub-interface-paths.conf` (the client-server
wire contracts) is refused in prepare, needing a formal release
instead — the one exception (polyforge#219) being a modified `.go`
file whose two versions differ only in Go comments: it passes as
comment-only, judged by the green tree's own `tools/gocommentonly`,
with one info line naming the file, and everything else (a mode
change, a new or deleted file, an unparseable version, no working
judge) still refuses — fail closed — while the diff's other AIHub-side paths (`tools/aihub-paths.conf`:
the server's insides, its SQL, the deploy tree) pass with one WARN
naming every hit — those changes stay undeployed and wait for a formal
release; a green tag whose lists are missing, empty or of an
unsupported shape is refused too (fail closed). The channel's
residual risk is the green tag's own ("The residual risk" below): the
tag proves its record matches the commit's gate, not who wrote it. The
development version is a SemVer pre-release of the next formal release,
so a formal release over a dev install is an ordinary upgrade while
the formal channel stays refused until it ships;
`tools/package-pi-web.sh` is the one packaging path both channels
share, and `docs/install.md` carries the operator's page — the
prerequisites, the boundaries and the way back.

## The test gate

One gate definition serves both the integrate workflow's full verification
and the release:

- **What runs.** The scope-engine plan — the engine the gated tree
  carries (`workflows/_shared/scripts/verify-scope`), else the lane's own
  copy beside the gate script, mounted read-only beside the clone — asked
  `--json --full --base HEAD`: the conf's fast gates, its full commands and
  the engine-appended dependency audit, in that order — with every command,
  the engine included, inside the container built from
  `.polyforge/Dockerfile.verify` — or, when the step's `image` parameter
  (a step dispatch's `PF_PARAM_IMAGE`, else `gate.py --image`, which wins
  and is recorded as the value's source) names one, inside that prepared
  image: **one image for every gated repo of the project**, resolved to
  its local ID and started by it, never built, never pulled, Dockerfile
  or not. The result records that local ID, where the value came from
  (`flag` or `param`) and the image's RepoDigests; the plan's image half
  and the gate id hash the ID alone. The workflow script runs it — the
  release and an operator the tree's own, `python3
  workflows/_shared/scripts/gate.py --isolation container` (`cmd/pf-gate`
  before), the integrate lane its lane snapshot's — through the workflow scripts'
  container executor (`pfstep.container`): the image tag
  `pf-verify-<clone name>:<hash>` (an image a verification built is
  reused), the clone mounted at its own canonical path (on that fallback, the
  lane's engine directory mounted read-only beside it), the repository's
  cache volume of the image's generation and the clone path —
  `pf-verify-cache-<repo>-<image hash>-<clone path hash>`, so two clones
  at different paths never share one volume's path-sensitive cache
  contents while the same path reuses its own; the environment
  allowlist, the
  limits and the 20-minute
  per-command timeout. The container is the only isolation a gate has: a
  tree without `.polyforge/Dockerfile.verify` at HEAD — and no prepared
  image named — is not judged (exit 2), never run on the host. A prepared
  image the machine does not carry is not judged either (exit 2, the
  fixed mark `pf-verify-image-missing` in the summary: the image is
  prepared by a person, and any other trouble it has is the user's to
  solve — the gate never pulls and never retries). The limits are the script's own flags
  (`--cpus` / `--memory` / `--pids`), else its defaults 8 capped at the
  host's core count / `16g` / 4096 — the machine's pf CLI config is no input
  of the gate (design r2 D7); a malformed flag is refused (exit 2) before
  any container starts. The gate passes only when
  every planned command ran and exited 0: a declared prerequisite the image
  lacks fails its command, nothing is retried, and a gate that cannot be
  judged — no Dockerfile at HEAD, no docker engine, a failed image build, a container that does
  not see the clone at its path (a nonce written into the clone's `.git`
  must read back inside), no plan, its deadline, an interrupt (SIGINT /
  SIGTERM), a container the gate itself removed while a command ran, a HEAD
  that moved during the run — exits 2, never a pass and never a failure.
  Nothing of the gate runs on the host, so a host-only difference no longer
  splits the verdicts: on 2026-11-08 the release's host-run `make test`
  failed `TestW348CellAddedAtRuntimeByReload` because the host had a docker
  client the container does not, while the containerized full bar of the
  same tree passed. `make test` stays a developer target; no release step
  runs it.
- **What a project provides.** A repository the integrate workflow gates
  needs only `.polyforge/verify-scope.conf` and
  `.polyforge/Dockerfile.verify`: the scope engine and the gate id each
  come from the lane when the tree lacks its own (which served recorded
  in the result and the green tag as
  `engine_source` / `gate_id_source`, `tree` or `lane`). The image must
  carry the gate's own needs — `python3` (≥ 3.9), `git`, `bash` and `sh` —
  beside the repository's own toolchain; a Go repository also needs
  `govulncheck` (the engine-appended dependency audit runs it), a
  repository with an npm lockfile also `npm`, and the container must reach
  the vulnerability databases. A tree without the Dockerfile at HEAD is
  not judged: that one the lane cannot provide — unless the step's
  `image` parameter names a prepared image, which then carries this list
  itself and needs no Dockerfile (docs/concepts.md, the
  verification-container section).
- **Its container's life.** The gate removes its container when it ends,
  at its deadline and on an interrupt. A gate killed outright (SIGKILL)
  cannot, so the container carries its deadline (label
  `pf.verify.expires`) and a keep-alive that ends the container — with
  whatever command still runs there — five minutes after it, the engine
  then removing it (`--rm`); and every gate's start removes its owner's
  containers (`pf.verify.daemon=pf-gate`) whose recorded deadline has
  passed.
  One still within its deadline may belong to a running gate and is left
  alone.
- **Running it.** From a clone's root — its `.git` a directory inside it,
  the docker engine seeing the clone at the same path (the container
  bind-mounts it there):
  `python3 workflows/_shared/scripts/gate.py --isolation container
  [--keep-going] [--image <ref>] [--log-dir DIR]` (`--help` is its full
  reference; `--image`, beside a step dispatch's `PF_PARAM_IMAGE`, is the
  hand run's way to name a prepared image). Exit 0:
  every command passed; 1: a command failed (its log tail is printed); 2:
  not judged. It needs python3 (≥ 3.9) and no build. `--plan-only` runs no command
  and prints the plan the gate would run — computed in the container as a
  run computes it — with its digest and the runner identity, as JSON.
- **The gate id.** `tools/gate-id [--show] [--image <digest>] [<rev>]`
  prints the sha256 of the text
  `polyforge-gate-id 1`, `dockerfile <sha256 of .polyforge/Dockerfile.verify>`
  and the conf's gate lines — every line whose key is `stack`, `fast_gate`,
  `full_command`, `check`, `check_requires_env`, `check_requires_cmd`,
  `check_timeout` or `audit_prod_level` (polyforge#113: a declared level
  moves the engine-appended audit command, so a green tag of one level is
  never reused for another), leading whitespace removed, in file order — each line
  ending in a newline, both files read from that commit (default `HEAD`);
  `--show` prints the hashed text. With `--image <digest>` — the prepared
  image's local ID, what `gate.py --image` passes after a run — an
  `image <digest>` line follows the dockerfile one, and a tree without a
  Dockerfile is allowed: the dockerfile line is left out; without
  `--image` the id is exactly what it always was. Comments and every other key leave it
  unchanged; the engine, the tests and the code are pinned by the commit a
  green tag names, not by the id. A tree without `tools/gate-id` is served
  by the lane's own copy (`pfstep/gateid.py`), byte-identical with this
  one by a consistency test, which the gate uses for its green tag.
  **The known limitation:** `tools/green-tag check` will never pass
  `--image` — it computes the id of the tree alone — so a repository that
  gates in a prepared image gets a green tag whose id it cannot reproduce
  on its own: the image is a person's, and the host that checks may not
  even carry it. Nothing changes for a repository that sets no `image`.
  (The release shared this limitation once; since polyforge#154 it reads
  no green tag at all.)
- **The plan digest.** A gate run records the sha256 of the plan as
  executed (its compact JSON encoding, the keys in the order below,
  non-ASCII as UTF-8): the image's content hash
  (the `<hash>` half of the tag — with a prepared image, its local ID),
  the container's cpus / memory / pids and
  every command in order with its name, phase, command line, declared
  `requires_env` / `requires_cmd` and the timeout it runs under; a
  repository that declares full-gate groups (polyforge#244) records each
  bound command's group and the parallelism the gate ran at — the plan
  digest moves with them, only when a group is declared, so a repository
  that declares none keeps its digest (and the green tags it already
  carries) byte for byte, and the gate id is untouched either way; the
  clone's own path inside a command line (the engine's appended audit names
  it) reads `<clone>`, so where a clone lives never changes the digest; on
  the lane's engine the snapshot's engine directory (the appended audit
  names it too) reads `<engine>`, so the same commit digests the same in
  every batch capsule, and a tree's own engine names its directory inside
  the clone — its digest byte for byte what it was.
  The runner identity beside it is `gate.py` and its
  `GATE_RUNNER_VERSION` (`2`; the Go runner's was `pf-gate` `1`, whose
  digests were of another encoding: a green tag it wrote is never reused), bumped
  whenever the verdict rules or the digest's input change.
- **Green tags.** The releasable marker is an annotated tag
  `green/<YYYYMMDD>-<n>` on the verified commit (the UTC date of
  `verified_at`; `n` is one past the highest number of that day among
  every name under `refs/tags/green/<YYYYMMDD>-` on the remote — a
  lightweight or malformed one included), whose message is one line of
  JSON:
  `{"commit":"<sha>","gate_id":"<id>","runner":"gate.py","runner_version":"<v>","plan_digest":"<sha256>","engine_source":"<tree|lane>","gate_id_source":"<tree|lane>","verified_at":"<YYYY-MM-DDTHH:MM:SSZ>","summary":"<text>"}` —
  a gate that ran in a prepared image adds `"image_digest":"<sha256:…>"`
  (its local ID; the gate id and the plan digest already hash it).
  Only the gate writes one: `gate.py --isolation container --mark-green
  --summary <text> [--remote <r>]` refuses a dirty worktree, a missing committer identity or
  an unreadable remote before it runs, and after a pass pushes the tag for
  HEAD — the only ref it writes on the remote is `refs/tags/green/…`,
  never a branch, never forced; a commit already carrying a tag of the same
  record is not tagged again — the record includes the run's
  `engine_source` and `gate_id_source`, so a tag another source wrote is
  never reused, and a record written before the fields existed is the
  tree's by construction; a pass whose tag could not be written exits 3.
  `tools/green-tag` only reads: `tools/green-tag check <commit>` (the
  commit must be HEAD, the worktree clean) exits 0, printing the tag, iff
  the commit carries a green tag on the remote that records that commit,
  HEAD's `tools/gate-id`, and the runner, runner version and plan digest
  HEAD's own `gate.py --plan-only` computes for HEAD now (under the gate's
  default limits; it is run only when the commit carries a green tag at
  all) — exit 1 otherwise, 2 when it cannot tell.
  So a result another runner produced (the daemon's verification, with
  flaky re-runs and pre-existing proofs) or a gate whose plan, image or
  limits differ is never reused. `tools/green-tag latest` prints `<tag>
  <commit> <gate_id>` of the newest one. Only the remote counts: a
  lightweight or local-only tag, a malformed message or one naming another
  commit is never green. Release tags stay `vX.Y.Z` (`vX.Y.Z-<name>.N` with a
  `.polyforge/release.conf`): the version
  computation, the resume rule and the Makefile's default `VERSION` ignore
  green tags.
- **Who marks a commit green.** The integrate workflow: its
  full-gate step runs the same gate with `--mark-green` on every gated
  repo's pinned head (`gate.py --capsule --pins`, the tag's tagger the
  lane's own identity), so a pass of the batch writes the tags. A human can
  still run `gate.py --mark-green` from a clean clone of a commit to release.
- **The residual risk.** A green tag proves its record matches HEAD's gate,
  not who wrote it: anyone allowed to push tags to the remote can still
  hand-write a tag of this shape, and the release would reuse it. Tag-push
  rights on the remote are therefore release rights.
- **In the release.** After the cross-reference check, `release.sh` runs
  NO test gate of its own (polyforge#154): the green integrate batch's own
  full-gate run - the run that made the batch green, on exactly the pinned
  commits the script releases - is the test evidence, no green tag is read
  and none is written (`tools/green-tag` stays, for the integrate workflow
  and the dev channel). The release still checks its own pre-claim
  preconditions: the pins' shape and the pinned commit's place on the
  default branch, the design-doc cross-reference check, the PR-only check,
  the workflow contract, the machine preflight. After the binaries build
  it runs the dependency audit (polyforge#113): the scope engine's own
  `audit` command, taken verbatim from `verify-scope --json --full` (a
  declared `audit_prod_level` rides in it), over the same trees the
  verification bar audits - never skipped by anything, for the advisory
  feed moves and a green batch says nothing about today's advisories.
  `RELEASE_AUDIT_CMD` (the fake-environment tests) replaces the whole
  audit gate. `release-manifest.json`, the assets and `release.sh
  --verify` are unchanged.
- **In the release (notes).** The release notes never exceed GitHub's
  125000-character release-body limit: `release.sh` counts bytes (the
  character count or more under UTF-8, the conservative side) and checks
  every form BEFORE the version is claimed, so a release never dies on the
  limit after the tag is pushed. The generated commit list is cut to the
  newest commits within a byte budget and ends with a 「还有 N 个提交」
  notice and a compare link on the previous release's commit id (never its
  tag name: a downstream origin may carry an older tag of the same name on
  another commit); a committed `docs/release-notes/<tag>.md` over the limit
  refuses the release instead - never truncated, a human's text is the
  human's to shorten. The first release of a suffixed line lists only the
  absorption's descendants in its generated notes (see above); between the
  line's own versions the range is unchanged.

## Release-lane failure classes (2026-10-29 to 2026-11-07)

This classification covers every release-lane work item that
ended failed in that window: 17 `failed_gate` and one deploy rollback (#71),
from each work item's recorded step output and the capsules'
`release.log`/`deploy.log`. `file:line` points at the code before the fix;
every class has a regression test in `test/w372_release_lane_test.go` unless
an earlier change already fixed it. polyforge#14 adds class H from outside
that window: a failure shape found in analysis and closed before it burned
a version, recorded here so the table stays the map of release-lane failure
classes.

| class | work items | root cause | fix | regression test |
|---|---|---|---|---|
| A. re-run after a partial or finished release refused | #267 #268 #285 #305 #306 #308 | the step adopted a tag on `origin_head` only with THIS capsule's own pre-release list (`workflows/release/steps/release.md:87-112`), so a continuation work item (new capsule) always ended `PF-RELEASE-ALREADY_RELEASED`; `release.sh:461-464` refused any tagged HEAD | resume: the step adopts a complete release (`release.sh --verify V` passes) or runs the procedure, which resumes `V`; `verify` accepts a resumed tag | `TestW372ReleaseAdoptsACompleteRelease`, `TestW372ReleaseResumeUploadsOnlyMissingAssets`, `TestReleaseAdoptionContract` |
| B. version burned after the claim | #120 (gh release create in another repo), #265 (docker push denied) | the tag push (`release.sh:589`) came before the publish prerequisites were known; after a failure `POSTFAIL` (`release.sh:596-620`) declared the version burned and a re-run refused it (class A) | the same resume finishes the claimed version; the preflight (D) and the repo guard (C) move both causes before the claim | `TestW372ReleaseResumesAfterAFailureAfterTheClaim`, `TestReleaseScriptPostFailTextIsAccurate` |
| C. wrong default repository | #120, #240 (first deploy attempt), #155 (first invocation) | `release.sh` once defaulted gh to the public mirror; the fail-loud fix (`release.sh:170,296`) then cost #155 an attempt; `deploy.sh` defaulted `GH_REPO` to the public mirror (fixed earlier: `deploy.sh:278`, 535ab3ee) | `release.sh` defaults to this repository's release repo and refuses, before any work, a gh repo that is not the one `origin`'s GitHub URL names | `TestW372ReleaseRefusesATagReleaseRepoSplit`, `TestW121ReleaseGHRepoFailLoud`, `TestW241DeployGHRepoDefault` |
| D. machine prerequisite found mid-run | #144 (node major), #265 (stored ghcr.io login that cannot push), #283 (ssh BatchMode) | node checked only inside the test gate (`Makefile:21`); the ghcr.io login was skipped whenever docker's config named ghcr.io (`release.sh:581-586`); ssh checked only at deploy step 0 (`deploy.sh:1230`), after release and audit | `release.sh` preflight before the gates (tools, node major, ghcr.io login from gh's `write:packages` token), every problem in one message; `deploy.sh --preflight`, run by the release step before anything is published (`PF-RELEASE-PREFLIGHT`) | `TestW372ReleasePreflightReportsEveryMissingPrerequisiteFirst`, `TestW372ReleasePreflightRefreshesAStoredGhcrLogin`, `TestW372DeployPreflightCatchesSSHBatchModeBeforeARelease`, `TestW372ReleaseStepRunsTheDeployPreflightFirst` |
| E. PR-only gate logic | #118 (genuine owner-direct commits: the gate was right; allowlist added later), #340 (index-blind `commits/<sha>/pulls`, fixed earlier by 5c7ab5b3) | left over: a failed GitHub read was reported as "without a merged PR" (`release.sh:254,269`) | a failed lookup is "PR lookup failed ... retryable, not a missing PR" (fail closed, before the claim); a merge commit the list lacks is confirmed through the PR its GitHub merge subject names | `TestW372PROnlyLookupFailureIsRetryableNotAMissingPR`, `TestW372PROnlyConfirmsAMergeCommitThroughItsOwnPR`, `TestW341ReleasePROnlyReliableAssociation` |
| F. test gate red | #155 (`deploy_sql_test.go:174`, a test bug since fixed), #184 (`TestW167ReportTailEmptyAndNoFallback`), #353 (`TestV5Kill9ChaosMatrix/quarantine_split`) | the gate ran before the claim but exited through `set -e` without a word (`release.sh:507`); the flaky tests are not fixed here | the gate refuses with "nothing built or published, no version claimed (V is still free)" or, on a resume, "V stays claimed and resumable" | `TestW372FailingTestGateConsumesNoVersion`, `TestW372FailingTestGateKeepsAResumedVersionResumable` (renamed by polyforge#154 to the audit-gate shapes below, the release running no test gate any more) |
| I. the release re-ran the batch's tests (polyforge#154) | — (closed in analysis, before it cost a release) | the release once re-gated the origin head itself: an integrate batch green, main moving on, meant either a second full gate (12 repos, about 64 minutes) or shipping a head nothing had tested as a batch | the release object is the most recent green integrate batch's pinned commits (passed with `--pins`); the batch's own full-gate run is the test evidence, and the script runs no test gate of its own | `TestReleaseScriptReleasesThePinnedCommitBehindTheHead`, `TestW405ReleaseRunsNoTestGate` |
| G. deploy procedure logic (fixed earlier) | #71 (rollback: the row-count guard read the migration's intended row deletion as loss), #240 #242 (a failed `/pf` probe read as version "directory") | `deploy.sh` post-swap baseline guard; `probe_ctr`'s last-word parse | 75a86952 (`expected_deltas`); 303d5555 and 9a4e9590 | `TestDeployAcceptsDeclaredRowDelta`, `TestDeployRefusesUndeclaredRowLoss`, `TestW243DualLayoutContainerDeploys`, `TestW243OldAihubLayoutPreflight` |
| H. release notes over GitHub's 125000-character body limit | #14 (found in analysis: a suffix line's first release once listed 3243 commits; closed before a release ran into it) | `git log $PREV..HEAD` listed the whole absorbed history on a suffix line's first release, and no length check existed anywhere, so `gh release create` would fail only after the tag was pushed and the image shipped | the suffix line's first release lists only the absorption's descendants (`--ancestry-path`); the generated list is cut to the newest commits within a byte budget (a 「还有 N 个提交」 notice and a compare link on the previous release's commit id); an overlong committed notes file refuses the release before the claim | `TestReleaseScriptSuffixVersion`, `TestReleaseScriptNotesTooLongAreTruncated`, `TestReleaseScriptNotesTooLongResume`, `TestReleaseScriptCommittedNotesTooLongRefused` |

## Clean-room acceptance (workstation)

The workstation image's acceptance is two halves: the scripted passes
(`sh smoke.sh onboarding`, `sh smoke.sh persist`) and the owner-run
evidence on real machines. This section is the checklist and the
sanitized evidence template; the measured evidence itself is attached to
the work item (polyforge#168), never committed to the repository.

### What "clean" means

- A fresh VM, or at minimum a new compose project name, empty volumes and
  a state after `docker logout` — never the development machine's
  `~/.config/polyforge`, data directory, volumes or workspaces.
- The host has Docker with compose v2 and the system `sh`, nothing else.
  `sh smoke.sh onboarding` refuses a host that carries `pf`, `aihub`, `pi`
  or `claude`; a development machine fails it honestly.
- The browser starts a fresh site session for the first-open check.

### The assets (polyforge#86)

A published release needs no checkout and no `gh`. The image address plus
the version is the whole install; the host-side files export from the
image itself, so the versions always match:

```sh
docker run --rm --entrypoint tar ghcr.io/silgrid/polyforge-workstation:<tag> \
  -C /opt/polyforge/host-files -cf - . | tar -xf -
```

writes `compose.yaml`, `seccomp.json`, `seccomp.json.sha256`, `Caddyfile`
and `smoke.sh` into the current directory — the smoke's own five-file
export set. There is no separate `.env.example`: `PI_WEB_PASSWORD` is a
compose-required environment variable, so export a long unique one, or
keep it in a permission-restricted `.env` the operator alone can read.
(The owner ruled on 2026-11-23 that this five-file set is the delivery
and the environment variable — or that restricted `.env` — stands in for
a sample file; AC1's `.env.example` wording predates #86's settled set.)
The newcomer mainline (`docs/getting-started.md`) and its `<PF_*>` image,
compose and smoke placeholders land with 91-docs (polyforge#166);
replacing them with #86's values is that page's follow-up, not this work
item's (same owner ruling). Then:

```sh
export WORKSTATION_IMAGE=ghcr.io/silgrid/polyforge-workstation:<tag>
export PI_WEB_PASSWORD='<a long, unique secret>'
docker compose pull
docker compose --profile aihub up -d
```

### AC1 — the fresh machine (scripted)

`sh smoke.sh onboarding` resets its own disposable project's volumes,
boots the default AIHub profile, and checks inside the container: the
image-managed `/api/onboarding` view has all four steps unfinished
(`nextStep` `aihub`, `dismissed` false) and the first boot's connection
is local (`mode` `local`, default Cell `default`, server
`http://<local-aihub>:<port>`, user and key ready); the `pf --json doctor`
necessary rows pass (`config`, `workspace mapping`, `workspace dirs`,
`server reach`, `daemon socket`, `daemon supervision`, `workflow lanes`,
`aihub projects`, `auth`); and `pf --json cell list` holds exactly one
`default` Cell that is `serving`, `valid`, on that local server. It also
proves the host carries no polyforge component. An HTTP 200 alone is
never a pass, and the report's overall `ok` is never the proof.

The AC1 proof line's `docker compose up -d` is this `--profile aihub`
boot: the compose file names a profile and compose starts no profiled
service without it (review r1#10). Then the human half: open
`http://<pi-web-host>:<port>` in a fresh browser session, sign in with
the password, and record that the first open shows the onboarding
wizard. The wizard asks for the AIHub step; on the
default path it is the image's local AIHub.

Evidence: the pass's PASS line, the doctor row statuses and the Cell row
(redacted below), the browser screenshot of the first open (no
credential in frame), and the `docker compose`/image versions.

### AC2 — a real ticket on the default path (owner-run)

Prerequisites the owner provides, supplied at the wizard or in the
container only — never on a command line, in a log, in a screenshot, in
the repository or in the ticket:

- the test repository `silgrid/polyforge-sandbox` (public, default branch
  `main`; a harmless change and an open PR are possible);
- a GitHub fine-grained `token` scoped to that repository only (Contents
  and Pull requests read/write) and the model-account `key`;
- both enter through the wizard, or through `stdin` / a
  permission-restricted `.env` on the acceptance machine.

The owner, following only the newcomer mainline, signs in to the harness,
files one develop ticket against the sandbox repository and runs it to a
merged PR. Evidence, all inside the container:

```sh
docker compose exec -T -w /workspace workstation pf --json file show <wi>
docker compose exec -T -w /workspace workstation pf --json doctor
docker compose exec -T -w /workspace workstation gh pr view <n> \
  -R silgrid/polyforge-sandbox --json state,mergedAt,url
```

The `file show` answer names the same develop ticket; the `gh pr view`
answer has `state` `MERGED` and a non-empty `mergedAt`; the doctor's
necessary rows pass (the same list as AC1). A PR that is only opened, a
ticket that does not correspond to the PR, a local-only simulation, or a
credential anywhere in the evidence is a fail. Until this evidence comes
back, AC2 is **not complete** — the default path is not claimed done.

### AC3 — the team path (NOT RUN this version)

The team mode (a second fresh environment connecting the wizard to a
shared AIHub) is **NOT RUN** in this version by the owner's ruling; it
does not block closing this work item. It needs a separate shared-AIHub
test account and a second clean environment; do not substitute a CLI
`pf cell add` for the wizard, and do not record it as a pass.

### AC4 — persistence, the checklist and the upgrade pointer

`sh smoke.sh persist` runs after a first boot in its own disposable
project: it completes the wizard through Pi Web's own API and proves the
onboarding completion record survives two `compose down && up` cycles
and a new image tag, beside the six volume facts (harness marker,
`cli.toml`, workspace file, AIHub user row, Podman image, components
current). The newcomer page's upgrade section
([`docs/workstation.md`](../workstation.md#upgrading)) points at the
in-container upgrade entry in [`docs/upgrade.md`](../upgrade.md)
(polyforge#92); the "a state survives an upgrade across two
image-bearing releases" test needs two published releases and is tracked
in polyforge#169 — this work item does not claim it.

### AC5 — Apple silicon (owner-run)

On an Apple-silicon Mac with Docker Desktop or OrbStack, in an empty
directory: pull the release's `linux/arm64` image
(`ghcr.io/silgrid/polyforge-workstation:<tag>`) and start it with the same
compose file, then run the in-container Podman verification:

```sh
sh smoke.sh podman-verify
```

Record the OS/architecture, the Docker/OrbStack and compose versions, the
image tag/digest, the commands and the output summary (redacted). A
skipped test, an amd64 image, a Linux-only run or a start with no Podman
verification is not a pass. Without an Apple-silicon machine, AC5 stays
open (review's call), never simulated.

### Redaction — the evidence template

Attach only these fields:

| Field | Content |
|---|---|
| work item | the sandbox develop ticket's id and title |
| PR | the `gh pr view` URL, `state`, `mergedAt` |
| environment | OS/architecture, Docker/OrbStack and compose versions, the image tag and digest |
| doctor | the necessary rows' names and statuses (pass/skip/warn), one line each — never the full document |
| cell | the default Cell's profile, `state`, `valid`, `server` |
| commands | the pass's PASS lines and the exit codes of the commands above |
| deviations | any step that differed from the documentation |
| reviewer | the second person who read the evidence for credentials |

Never attach a `token`, a `key`, an auth file, a full `env` dump, an
expanded `docker compose config`, a full `docker inspect`, full doctor or
account-API text, or a `screenshot`/log that contains any of them. The
redaction reviewer confirms the absence of those values before the
evidence is attached to the ticket.

## Build and test

```
make check     # build + vet + fmt + xrefs + test, all packages, + pi-web lint/test
make test      # unit packages, then the e2e suite in parallel (a developer subset)
python3 workflows/_shared/scripts/gate.py --isolation container  # the full verification (the integrate gate; the release runs none)
make xrefs     # design-doc cross-references only
make pi-web-build  # the pi-web package's production build (pi-web/)
make pi-web-lint   # pi-web: npm run lint + tsc --noEmit
make pi-web-test   # pi-web: npm test
make pi-web-e2e    # pi-web: every e2e suite (npm run test:e2e:all)
go build ./...
go test ./... -timeout 20m  # the same, e2e suite serial (over go's 10m default)
```

`make fmt` lists tracked `.go` files only, and `pi-web/go.mod` is a marker
that ends the root module there, so the Go gates never walk
`pi-web/node_modules`. The full verification bar is the union of the Go
bar and the pi-web package's bar
([contributing](../contributing.md)); a `pi-web/` change always runs it
in full.

`make test` runs the `./test` e2e package through
`test/e2e-parallel.sh`: one process per test, `E2E_JOBS` at a time
(default: the CPU count, at most 8), slowest first; `E2E_RUN=<regexp>`
narrows it to matching tests.

`make xrefs` checks the cross-references and section anchors of
`docs/design/polyforge-vnext/` (archived docs excluded); it skips with a
message when python3 is missing. `.polyforge/release.sh` runs the same
check before its test gate ([The test gate](#the-test-gate)) and fails the
release instead of skipping, so
run `make xrefs` whenever a change touches the design docs.

Opt-in tests (skipped with a clear message unless their variable is set):
`POLYFORGE_TEST_SYSTEM_INSTALL=1` runs the installer scenarios, which
write `/usr/local/bin/pf` (disposable hosts only).

Minimal external dependencies: pure-Go SQLite (modernc.org/sqlite),
yaml.v3, goldmark, jsonschema, klauspost/compress, x/sys.

## Contributing and change coverage

Change coverage is tiered by a change's behavior face, and the
disciplines that govern when new coverage must be added, live on the
[contributing page](../contributing.md).