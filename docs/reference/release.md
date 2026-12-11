# Release, build and test

How a release is cut, what the build and test surface is, and where each
authority lives. The [concepts page](../concepts.md) defines the terms
(bundle, lane, gate); the unattended-mode policy that releases never
merge unattended is there too. Where this page says "the daemon", it means
the station's execution engine — the part of a host's one resident process
that claims and runs work items; the `[daemon]` config table keeps its
name.

## Polyforge release version order

The strict product-release comparator is separate from the one used for
third-party tools. A signed payload uses the bare version; a Git tag adds
exactly one lowercase `v`. Neither form accepts whitespace, build metadata
or leading zeroes in numbers. A bare version is at most 128 characters.

Compare the three core numbers first. Within a core, the order of existing
lines is `-dev.N`, `-gmi.N`, `-rc.N`, then the stable version. Serials are
compared as exact integers. The proposed migration bridge `0.3.0-rc.3.1`
sorts after `0.3.0-rc.3`; it is not a general extra numeric segment.

An `X.dev.N` version sorts immediately before its anchor `X`, with `N`
a positive integer in ascending order for a shared anchor. The anchor is
an `-rc.N` or stable version. For example:

```
0.3.0-rc.3 < 0.3.0-rc.3.1 < 0.3.0-rc.4.dev.1 < 0.3.0-rc.4.dev.2 < 0.3.0-rc.4 < 0.3.0
```

The dependency-free implementation is `packages/shared/src/release-order.mjs`.
Other runtimes can test against `conformance/tables/release-versions.json`.
The host image and the Bundle each ship a byte-identical copy next to their
launcher. When both operands are bare product versions, the launcher uses
this order; compatibility spellings keep their previous SemVer order.
Local staging directly imports this comparator, and the release kit's
version admission and order (`tools/release/lib/release-version.mjs`: which
`--version` a run accepts, and the preflight's "newer than everything live on
the channel") use the same module. The distribution VM's standalone
`pf-channel` uses a separate Python runtime key generated from the same rule
source as JS (`tools/release/gen-release-order.mjs`). The shared vectors
verify versions its existing grammar already admits; they do not generate
the rule. `.polyforge/release.sh --channel dev` admits and ranks its
`--version` by calling this module with node; `.polyforge/deploy.sh`, which
also runs on the AIHub's server where there is no node, carries an awk port
(`VORD_AWK`) that orders every comparison it makes — target against the
running version, the downgrade refusal and which `deploy/sql/<version>`
directories are candidates — and is tested against the shared vectors.
Third-party comparisons are separate.

## Release flow

The platform ships with zero release-specific code in its engine: a
release is a work item filed against the project-agnostic `release`
workflow bundle (`workflows/release/`), and the delivery lanes
(`develop`, `micro`) never release or deploy. A release is its
milestone's version ticket (`pf file release`, docs/reference/commands.md):
the host files it and judges its gate, and a project maintainer's `pf file
release confirm <id>` binds it to the release bundle and makes it ready —
nothing else binds that bundle (or ask the routing skill: "release" /
"deploy" / "发版"). If the goal names a bump (`major`, `minor`, `patch`) it
is passed verbatim to the repo's procedure; otherwise the repo default
applies.

The bundle runs three gate steps — `release` (the latest finished
integrate batch of the default branch, resolved by the lane's own command
and taken only when it is green with no known red left unwaived — refused
with named codes before any version is claimed otherwise, e.g.
`PF-RELEASE-NO_GREEN_BATCH`, `PF-RELEASE-LATEST_NOT_GREEN`,
`PF-RELEASE-KNOWN_RED`; the procedure runs as `.polyforge/release.sh
[bump] --pins <file>`, after the deploy procedure's read-only
`.polyforge/deploy.sh --preflight` when the project has one and, on a first
run, a read of the README, install and upgrade docs against the changes since
the previous release tag — a mismatch the work item's `## 已定` does not rule
on 【照发】 stops the release, never an edit), an independent `verify`
(`release.sh --verify <version>`; only a pass writes the version
`deploy` reads) and `deploy` (`.polyforge/deploy.sh <version> --confirm
<version>`; a project without `deploy.sh` releases without deploying).
Anything that stops the lane before the version is claimed — a refusal, a
preflight, a procedure that exits before its claim, a deploy refused before
touching production — parks the work item (`blocked`), nothing published,
and the same work item runs again once the cause is fixed. A failure after the claim terminates the work item: published tags, releases and images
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
host only with the workflows it runs (on a dev.29 host they ship in the
host Bundle, and the station names its own workflows directory — there is
no fallback to an installed release's copy). Between the merge and the
first release cut with the new script, a daemon still running the old lane
text calls the procedure
without `--pins` — from the origin head, per its old text — and the new
script refuses (`--pins <file> is required`), nothing built or published:
the lane cannot cut that first version, by design (never a silent branch-head
release). The release that ships the new convention is therefore cut by
hand: take the project's most recent green integrate batch (its record's
`main`, through the aihub), write the pins file
`{"batch": "<id>", "repos": {"<repo>": "<sha>", ...}}`, sit the owner repo
at its pinned commit and run
`.polyforge/release.sh [patch] --pins <pins file>` yourself; once the
daemon runs that release's lane text, the text runs the resolver and
the lane releases on its own. The
step-by-step checks and failure codes are in
[workflows/release/README.md](../../workflows/release/README.md)
and its steps.

How the lane runs the procedures: each
step's own agent runs its procedure itself — in the owner repo, inside one
tool call, under the daemon's command PATH (the step's own `PATH`: the
`[daemon] command_path` the daemon's own in-process commands run under,
the PATH the station hands its engine when unset), the output teed into the capsule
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
and `deploy`, like `verify`, run on their step key in the workspace yaml
(`steps.<project>.<step-id>.models`), else the project default, else the
host default chain ([config](config.md), `steps:`).
No gate of the lane is waivable (`waivable: false`) and none declares
`on_fail`: a FAIL ends the work item, and a `waive` hand-off is refused. A step process killed mid-procedure (kill -9, say) takes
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
  non-zero. Before a deploy — the first one on a machine, and the first
  upgrade of a shared AIHub from the Mac app — check the deploy
  configuration (`deploy.env`, or each Cell's `deploy-<profile>.env`)
  against the server: `DEPLOY_LOCK_FILE` is the `.deploy.lock` beside
  `COMPOSE_FILE`, `COMPOSE_FILE` is the compose file the aihub container
  was started from (its `com.docker.compose.project.config_files` label),
  `/data` is a bind mount, and the server has root SSH, Docker with the
  compose plugin, python3 (SQLite 3.35 or newer), zstd, rsync, flock and
  curl. `deploy.sh --preflight` and step 0 refuse the first two
  otherwise; changing the file is a deployment change for the owner,
  made while no deploy runs.

This repository's own procedures are the authority for everything they
do — the version scheme, the PR-only check, the test gate, the
artifacts, the deploy lock, backups, the upgrade-SQL switch window,
automatic rollback and the machine preconditions: read the header
comments of [.polyforge/release.sh](../../.polyforge/release.sh) and
[.polyforge/deploy.sh](../../.polyforge/deploy.sh). In short:
`release.sh` (vX.Y.Z, or vX.Y.Z-<name>.N with the suffix configuration
below; patch bumps only — no argument means `patch`;
`minor`/`major` are refused, a middle-number jump needs an explicit
owner ruling; the floor is the highest plain release tag on origin, by
plain SemVer precedence — the version-line cutover that once ranked
`v0.2.x` above the retired `v2.x` line left in polyforge#300) is the one
release entry for every artifact of a tag: it
publishes the one payload asset its header lists — `aihub-image.digest` —
plus `SHA256SUMS` covering it and `release-manifest.json` (the tag, the
commit, every payload with its sha256 and the ordering statement), and one
image:
`ghcr.io/silgrid/polyforge-aihub:<tag>`, built from the linux-amd64 build of
`cmd/aihub` (`make release`) with the entrypoint `/aihub` (the image stays
linux/amd64-only; another
deployment names its own package with `RELEASE_IMAGE`, and `deploy.sh`
with `GHCR_IMAGE`). The v0.2.x releases also built and published the
single-container workstation image (`workstation-image.digest`,
polyforge#86); it is retired, its source tree `dist/workstation/` left the
repository in v0.3.0, and no release builds or verifies it any more. A
resume keeps the image that is already in the registry. GHCR creates the
package on its first push, and a new package is private: once, an owner of
the organization makes it public (the package's settings, "Danger Zone",
"Change visibility", Public) so the image pulls without a login. A fresh release (not a resume) refuses
before any build or claim when its image tag already exists in the
package, so it never pushes over another build's image. The v0.2.x
releases also carried the Pi Web package `silgrid-pi-web-<tag>.tgz`; it
left the release with `pi-web/` in polyforge#286 dev.30. The aihub image
is published with the tag; `release.sh --verify` checks the exact asset
set, `SHA256SUMS` and the manifest (a release that still carries the Pi Web
tarball fails its asset-set check). Before
anything is built, `release.sh` checks the workflow contract against the
previous release: while `internal/common/workflow/contract-pending.md`
registers an incompatible change and `ContractVersion` is still the
previous release's, it refuses and names the bump to make; a bump releases
only by one and with the list emptied; an empty list needs no bump and no
drain ([workflow contract](workflow-contract.md), "Versions and the
drain"). A previous release whose tree carries no workflow contract (no
`internal/common/workflow/contract.go`, or one without a `ContractVersion`
line) makes the release the first with one: it must declare
`ContractVersion` 1 with an empty list, else it refuses. The release
publishes no `pf` binary (since dev.29; the v0.2.x releases published a
linux and two macOS builds of the Go `pf` for the removed host installer):
a host's `pf` CLI and its built-in AIHub ship inside the host Bundle
([the distribution channels](#the-distribution-channels-release-rc-dev)
below) and change only through the Bundle's update ([install](../install.md)).
Promoting the server and updating hosts stay separate, manual decisions — a
change on the host side only does not require the server to follow; an
upgrade order is needed only for a change to the daemon↔aihub wire
contract. `deploy.sh` promotes the image onto the aihub service host with
seconds of downtime (no startup auto-migration, see
[upgrade.md](../upgrade.md)), reading the new server's version with
`/aihub -version`. It deploys onto a running AIHub of `v0.3.0-dev` or
later only: a `v0.2.x` AIHub (whose image answers `/pf aihub -version`)
is first upgraded with a `v0.3.0-dev.31` checkout's `deploy.sh`.

`deploy.sh` deploys the AIHub path above and nothing else:
`.polyforge/deploy.sh <version> --confirm <version>`,
reachable by the release workflow's deploy step and a human operator (both
need the confirmation). (The `pi-web` component left with `pi-web/` in
polyforge#286 dev.30, and with it the `--component` flag that chose
between the two: it is an unknown flag now, exit 2.)

The same script has a second mode for the AIHub's own server
(polyforge#302): `./deploy.sh <version> --on-server --package <dir>`
(`--dry-run`, or `--confirm <version>` with any `--confirm-prune`), run
from the deploy package the Bundle channel publishes beside the AIHub's
image archive. The Mac app's Settings › AIHub 「升级…」 downloads both onto
the server, checks them against the signed channel envelope and runs it
there, detached; an operator can run the same command. It needs no deploy
configuration, ssh or GitHub: the running aihub container states the
compose file, project, service, `/data` and published port; the archive
is checked against the package's `imageId` before anything changes, then
loaded and tagged by that ID; the upgrade SQL is the package's
`sql/<version>/` tree; the rollback image is the running one, reused when
it verifies. The package's `sql/` must match the `sql/SHA256SUMS` the
release kit sealed it with (a missing `sql/` refuses, never reads as "no
SQL"), and the release kit cuts no package whose `deploy/sql/<version>`
dirs differ from any shipped revision's — every `v*` tag and every
Bundle channel release it recorded (`sql_frozen`): server mode has no git
to compare them again. A running pre-release must be one of the
package's `released-versions`. `/data` must be a bind mount, and
`BACKUP_KEEP` comes from `<compose dir>/.deploy.keep` (`all` or a number;
default 3). The backup stays on the server (no off-host copy; the plan
says so), and the mode only upgrades (`--force`, `--preflight`
refused). Both modes take one lock, `<compose dir>/.deploy.lock` — a
deploy configuration whose `DEPLOY_LOCK_FILE` names another file is
refused, as is a `COMPOSE_FILE` that is not the container's own compose
file — so a command line deploy and the Mac app's upgrade never run at
once, and both print the plan once more as `@plan<TAB><key><TAB><value>`
lines (`from`, `to`, `sql`, `backup`, `prune`).

### Domain and HTTPS (域名与 HTTPS)

A shared AIHub can be served at a domain over HTTPS: set
`AIHUB_DOMAIN=<host name>` (for example `aihub.example.com`; no scheme,
port or path) in the deploy configuration, and add the domain's DNS `A`
record pointing at the server's public address first. The command line
deploy then keeps a Caddy front before the AIHub: the compose service
`aihub-https`, which `deploy.sh` writes at the end of the server's compose
file and rewrites whole on every deploy. It listens on 80, 443 and
443/udp, gets the domain's Let's Encrypt certificate and renews it by
itself, answers plain HTTP with a redirect, and proxies to the AIHub
service. Its `Caddyfile`, its `aihub-https/data` (the certificates) and
`aihub-https/config` dirs and a `deploy-probe` dir sit beside the compose
file and persist across deploys and rollbacks. The image is the host
installer's pinned Caddy (`caddy:2.10.2-alpine` by digest), pulled on the
deploying machine and shipped to the server like the AIHub's image, under
the local tag `polyforge/aihub-https:caddy-2.10.2-alpine` — the server
never pulls. The front is (re)created after step 7's checks, and the
domain is fetched once more; a front that does not answer yet is a
warning, not a rollback, since the AIHub itself is verified.

Step 0 — the dry-run included — checks from the deploying machine that
the domain reaches the server: the server holds a one-time token and the
deploy fetches it through the domain. While no front runs yet, a throwaway
listener on the server answers on 80 and 443 for at most 30 seconds; once
the front runs, the fetch goes through it over HTTPS and its certificate
is checked. The deploy refuses, changing nothing, when the domain does not
resolve, when 80 or 443 cannot be reached, when another machine answers
(the address it answered from is named), when the certificate is not
valid, or when 80 or 443 is taken on the server by another program. Run
the deploy from a machine outside the server's network: the check is
made from where the deploy runs.

The plain `:8080` stays published while the domain is new
(`AIHUB_PLAIN_PORT=open`, the default; the plan says so). Once
`https://<domain>/` works and the hosts point at it, set
`AIHUB_PLAIN_PORT=local` and deploy again: the AIHub's `8080` is then bound
to the server's loopback address only (the deploy's own polls on the
server still reach it). `local` is
refused while no front answers for the domain, so both ways in never
close at once; `open` publishes `8080` again. A front serving another
domain is changed by hand (stop `aihub-https`, then deploy). Server mode
(`--on-server`, the Mac app's 「升级…」) does not manage the front: it
refuses `AIHUB_DOMAIN`, and leaves an existing `aihub-https` block as it
is. Without `AIHUB_DOMAIN` none of this runs and the deploy's output and
compose edit are unchanged.

The deploy configuration follows the work item's Cell: the daemon gives
every step process its Cell's facts — `PF_CELL` (the Cell's name),
`PF_CELL_SERVER` (that Cell's server) and `PF_DEPLOY_ENV` (the deploy
configuration file its deploys read: `deploy.env` for the default Cell,
`deploy-<profile>.env` for a named one, in the Host configuration
directory) — and `deploy.sh` reads that file when it is set, refusing,
before any work, when it does not exist — a Cell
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
single-target one above, unchanged. With two or more, `deploy.sh`
checks before any network work — a real deploy,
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
unknown here, so it is handled by hand (`not_changed`). A development
build (`vX.Y.Z-rc.N.dev.M`, this repository's own channel) is no exception: a
dev release carries its tag, so it passes like any release, and a dev
build deployed by hand without a release record is handled by hand too.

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
test gate and the build. `deploy.sh --preflight`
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

The upgrade-SQL plan of a deploy is the `deploy/sql/<tag>` dirs in
(running, target] by plain SemVer precedence, together with the schema the
target carries: every `deploy/sql/<version>` dir of the target's own tree
that sorts after the running version (polyforge#301), each version once,
ascending. A pre-release target sorts below its core release, a build may
embed a later dir — `v0.3.0-rc.1` carries `deploy/sql/v0.3.0` and
`deploy/sql/v0.3.1` — and a dir's own tag may never have been fetched (or
released), so no range of tags reaches them; yet the binary carries their
schema, exactly as `pf aihub migrate` compares the embedded set with a
host's store. Each such dir is read from the target's tree, and its probe
decides like every other's: applied, it is skipped; not applied, it runs
in the window and is rolled back with the rest on failure. The retired
internal `v2.4.0` … `v2.20.x` dirs never take part; any other dir that
sorts after the target on another major line is refused (the tool does
not guess whether that binary carries it).

**A `deploy/sql/<version>` dir is frozen from the first tag whose tree
carries it — a dev or rc tag included.** Its probe is structural, so a
store that took the shipped `upgrade.sql` would read an edited one as
applied and the new binary would run without the change. `deploy.sh`
compares every dir the running version's tree and the target's tree share
(and each candidate with its own tag, when that tag is here) and refuses a
difference, even with `--force`; a fix ships as a new version dir. This
needs the running version's tag in the local repo (`git fetch --tags`)
whenever the target's tree has a `deploy/sql` dir to compare.
If `git` cannot list a tree's `deploy/sql` (a missing object of a partial
or shallow clone), the deploy is refused.

A downgrade (`v0.3.1` → `v0.3.0`) needs `--force`, and is refused when the
running version's tree carries a `deploy/sql/<version>` dir the target's
tree does not — that older binary would start on a schema it does not
know, and `deploy.sh` runs no rollback SQL for a downgrade. By hand, with
the service stopped: for each crossed version, newest first, whose
`probe.sql` answers 0 (applied), run its `rollback.sql`; a version whose
probe answers nonzero was never applied and needs nothing. A target whose
tree carries every dir of the running one is allowed: `v0.3.0-rc.1` →
`v0.3.0-dev.31` (both carry `v0.3.1`).

A suffixed release version `vX.Y.Z-<name>.N` is ordered by SemVer 2.0
precedence wherever `deploy.sh` compares versions — its
upgrade/downgrade check and its upgrade-SQL plan: the core numerically,
then a pre-release below its core release, pre-release identifiers one by
one (numeric ones as numbers and below alphanumeric ones, alphanumeric ones
in ASCII order, a shorter prefix first). So `v0.3.0-<name>.9` →
`v0.3.0-<name>.10` → `v0.3.1-<name>.1` are upgrades, `v0.3.0-<name>.2` →
`v0.3.0-<name>.1` and `v0.3.12` → `v0.3.0-<name>.1` are downgrades, and
`deploy.sh`'s SQL plan for (running, target] follows the same order. A
running version that is not a release tag (`dev`) has nothing to compare:
`deploy.sh` refuses when it cannot read a release tag from the running
aihub.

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
way. The name lives only in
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
     GitHub release: aihub-image.digest, SHA256SUMS,
     release-manifest.json
                              |  +  ghcr.io aihub image <tag> (linux/amd64,
                              |     cmd/aihub, entrypoint `/aihub`)
                              v
 DEPLOYMENT: `deploy.sh` for the aihub host only; hosts update through
 their Bundle (the development channel below), never from this release
```

## The distribution channels (release, rc, dev)

Hosts do not take the formal release above: their software comes from the
distribution channels. There are three public channels, one mechanism:
`release` (正式版), `rc` (预览版) and `dev` (开发版), each at
`https://dl.polyforge.silgrid.ai/channels/<channel>/`; the channel name is the
directory and the `channel` field of every signed envelope in it. All three
are signed by one key, key name `dev`, key id `dev-1a312310322d2bf5` (the
public key is `https://dl.polyforge.silgrid.ai/keys/dev.pem`), and all three
are publicly downloadable. The user picks which channel a host and a Mac
app follow (a host offers `dev` once it is signed in to the official AIHub);
a switch only moves forward (an update is taken when the chosen channel's
latest is newer than what runs, never a downgrade).
A Mac app with no saved choice uses the public channel in its signed
`Resources/kiri/release.json` (`defaultChannel`). Only dev packages default
to dev. Installer promotion preserves those bytes and the user's saved
choice. Mac first boot downloads `base/arm64` from the effective channel.
An app-only run checks the default channel's live signed image and archive.
Image and full runs check the same release's staged signed image and archive.
Both require the package's `minBaseLevel` or higher.

`tools/release/dev-release.sh --channel release|rc|dev` publishes to any of
them; only the target directory differs (`--channel` has no default; the
home page is <https://polyforge.silgrid.ai>, with one download section per
channel). Every version the run accepts and the order it checks against what
is live follow the release order above: `0.3.0-rc.N`, a development build
`0.3.0-rc.N.dev.M` (before `0.3.0-rc.N`), `0.3.0`.
One run publishes one commit: the HEAD of a dedicated release worktree,
detached on that commit and clean. A run builds, smoke-tests and rehearses
before it publishes, and `--until rehearse` stops with nothing published.
Its release kinds are `bundle` (often: the pages, the host service, the
launcher, pf — the Bundle envelopes of both architectures, never a client),
`app` (a change to the Mac app or the Android app), `image` (rarely: a new
base level, a stage 0 fix, a security update) and `full` (all three). The
smokes of a `bundle` or `app` run start from the images of the last `full`
or `image` run to the same channel (the kit keeps that state per channel).
Every envelope is signed on the development machine; the channel's server
never sees the private key. The procedure, its steps, its hard constraints
and how a failed run resumes are in
[tools/release/README.md](../../tools/release/README.md) (in Chinese). The
old `/bundle/dev` and `/bundle/dev2` channel is retired: a run neither reads,
checks nor needs its server (`pf286-dev-bundle-http`), and the release
config no longer requires `PF_RELEASE_LEGACY_ORIGIN`.

A release rehearsal, `dev-release.sh full --rehearsal`, runs the same
steps through `rehearse` and then puts Docker back and deletes its key: it
publishes the `test` channel only, signs with a key made for the run (the
release's private key is never read, and nothing it signs verifies on a
host), never contacts the distribution VM, reads the release state
and artifacts through copies, writes no handoff and never resumes. The
repository's rehearsal procedure is `.polyforge/rehearse.sh`, declared by
`.polyforge/rehearsal.json`: it rehearses one mainline commit in a
throwaway worktree, after assembling the upgrade-note fragments there as a
release does, and reports the commit and every check (exit 0 green, 1 red,
2 error).
Its `release_paths` are the release tooling and the product surface the
release smokes run (the installer and compose files, the host service and
`test-host.mjs`, the Kiri launcher, the migration, the client's main,
preload and local page interface, the Android app): a landing on one fires
a rehearsal at once, other landings once a day. A version ticket's gate
passes only once the latest finished rehearsal of its branch is green and
covers the commit the release batch pins — it ran at that commit, or at a
first-parent descendant with no release path changed in between
([workflow contract](workflow-contract.md#release-rehearsal)).

A host installs its own release's lanes (the signed Bundle's
`workflows/_official.json` names them): no step writes an AIHub's lanes.

The Bundle channel carries the shared AIHub too, from rc.1
(polyforge#302): the bundle and full runs build its image per
architecture around the same `aihub` the Bundle's built-in AIHub ships
(release gate 2 compares them) and publish `aihub/amd64`, `aihub/arm64` —
the image archive and the deploy package under one signed envelope — for
the Mac app's 「升级…」 above. The GHCR release of the shared AIHub stays
the command line's source: `.polyforge/release.sh --channel dev --version
<version> --commit <sha>` releases it — an rc `vX.Y.Z-rc.N` or a
development build `vX.Y.Z-rc.N.dev.M` (`vX.Y.Z.dev.M` before a stable
`vX.Y.Z`), tagged, imaged and released under that exact name, e.g.
`v0.3.0-rc.4.dev.1`; the retired `vX.Y.Z-dev.N` line takes no new
release — and `.polyforge/deploy.sh` deploys it like any release, both
ordering versions by the release order above (a development build below
its anchor) — still the only two entry points. The dev
release publishes what a formal release does (the annotated tag, the image
`ghcr.io/silgrid/polyforge-aihub:<tag>`, a GitHub release with the same
three assets, marked a pre-release) and runs the same checks, except three
that belong to the formal main line: it reads no green-batch pins (its notes
say its test evidence is the dev channel's own release gates), it runs no
PR-only check (the dev line's first parents are lane merges), and its
version is `--version`, which must rank above every other release tag on
origin. Its release object is `--commit`:
a clean release worktree detached at that commit, the commit already on a
branch of origin (a tag push would publish it otherwise); the binary is
built from `git archive` of the commit. Publishing is public and cannot be
undone: `--dry-run` runs every check and the build and stops before the
claim, printing what it would publish; a real run needs `--confirm <the
version again>`. The formal path never reads a dev tag, and `--verify`
audits formal releases only.

A deploy deletes a backup only by name (owner ruling 2026-12-05): step 5
keeps `BACKUP_KEEP` verified `aihub-backup-*` directories on the server and
locally (default 3; `all` keeps every one, set in the environment or the
deploy configuration file), and when the plan would delete any, the plan —
`--dry-run` included — lists them with the exact `--confirm-prune
<name>,...` flag, and a real deploy refuses before any change until that
flag names each one; step 5 then deletes only directories of that
confirmed plan. For a target from v0.3.0-dev.30 on, the plan also names the
AIHub's own snapshots under `<data>/backups` that its next `pf backup` would
remove (the AIHub keeps the newest `--backup-keep`, default 3); the deploy
itself takes and removes none.

The home page shows the dev channel's entry only to a visitor whose key
hashes to a line of the VM's developer list,
`/etc/polyforge/site/dev-channel-hashes` (apps/site/README.md). The list is
the members of the `polyforge` project on the public AIHub: the sha256
(`key_hash`) of each member's unrevoked api keys, exported by the
admin-only `GET /api/v1/projects/{id}/key-hashes`. The release machine's
`tools/release/vm/refresh-dev-list.sh` exports it and writes it through
the VM's `pf-dev-hashes`, the forced command of a key whose only power is
replacing that one root-owned file (each line 64 lowercase hex digits, a
size cap, an atomic rename; any refusal or failure leaves the old list);
the publishing account still cannot write it. `publish-vm` runs the
refresh once after every publish to `release`, `rc` or `dev`; run it by
hand after a member joins or leaves or a key is revoked. A failed refresh
fails `publish-vm` without undoing the publish, and resuming `publish-vm`
then retries only the refresh. Setup and boundaries:
[tools/release/vm/PROVISION.md](../../tools/release/vm/PROVISION.md),
"Developer list".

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
  carry the gate's own needs — `python3` (≥ 3.12), `git`, `bash` and `sh` —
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
  not judged. It needs python3 (≥ 3.12) and no build. `--plan-only` runs no command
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
  and none is written (`tools/green-tag` stays, for the integrate
  workflow). The release still checks its own pre-claim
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
| G. deploy procedure logic (fixed earlier) | #71 (rollback: the row-count guard read the migration's intended row deletion as loss), #240 #242 (a failed `/pf` probe read as version "directory") | `deploy.sh` post-swap baseline guard; `probe_ctr`'s last-word parse | 75a86952 (`expected_deltas`); 303d5555 and 9a4e9590 | `TestDeployAcceptsDeclaredRowDelta`, `TestDeployRefusesUndeclaredRowLoss`, `TestW243ProbeReadFailureCarriesRawOutput`, `TestW243OldAihubLayoutPreflight` |
| H. release notes over GitHub's 125000-character body limit | #14 (found in analysis: a suffix line's first release once listed 3243 commits; closed before a release ran into it) | `git log $PREV..HEAD` listed the whole absorbed history on a suffix line's first release, and no length check existed anywhere, so `gh release create` would fail only after the tag was pushed and the image shipped | the suffix line's first release lists only the absorption's descendants (`--ancestry-path`); the generated list is cut to the newest commits within a byte budget (a 「还有 N 个提交」 notice and a compare link on the previous release's commit id); an overlong committed notes file refuses the release before the claim | `TestReleaseScriptSuffixVersion`, `TestReleaseScriptNotesTooLongAreTruncated`, `TestReleaseScriptNotesTooLongResume`, `TestReleaseScriptCommittedNotesTooLongRefused` |

## Build and test

```
make check     # build + vet + fmt + xrefs + test, all packages
make test      # unit packages, then the e2e suite in parallel (a developer subset)
python3 workflows/_shared/scripts/gate.py --isolation container  # the full verification (the integrate gate; the release runs none)
make xrefs     # design-doc cross-references only
go build ./...
go test ./... -timeout 20m  # the same, e2e suite serial (over go's 10m default)
npm ci                # the npm workspaces (apps/client, apps/workstation/service, packages/*), one root lockfile
npm run check         # typecheck + test:unit + test:station + make aihub-check
make aihub-check      # webui build, then go build/vet/gofmt/test over cmd/ and internal/
npm run test:browser  # client Playwright suites, in a loopback-only network namespace (tools/netns-run.sh)
npm run test:e2e      # client workstation-e2e, in the same namespace
```

The root `package.json` scripts run the workspaces' own scripts and the
station-side suites. `npm run test:unit` (`tools/test-unit.sh`) runs every
workspace's `test:unit` at once on 8 CPUs or more, each one's output
printed whole when it ends and a summary of each one's exit code and
seconds; `TEST_UNIT_SERIAL=1`, or fewer than 8 CPUs, runs them one after
another. `npm run test:station` runs the station-side suites
(`tools/test-station.sh`, the same commands as the release kit's verify
step; `tools/test-station.sh launcher channel` runs
only the suites named, and its summary gives each suite's exit code and
seconds). On 8 CPUs or more it runs launcher (its test files six at a
time) and channel (segfetch.sh under dash and bash at once) each beside
the other suites; each suite's output goes to a log as it
runs and is printed whole when that suite ends, and an interrupt or a
timeout prints what the unfinished suites said so far and ends every
process they started. `TEST_STATION_SERIAL=1`, or fewer than 8 CPUs, runs
them one after another with live output (launcher one file at a time).
`tools/netns-run.sh` needs root; `PF_NETNS=0`
runs without the namespace, where the channel and site suites refuse to
run beside a default route. `npm run build:pf` bundles the TypeScript
`pf` CLI (`packages/pf-cli`) into one JavaScript file,
`packages/pf-cli/dist/bin/pf` by default.

`make fmt` lists tracked `.go` files only: an untracked tree (an older
checkout's `pi-web/node_modules`) may carry stray `.go` files. The full
verification bar is the Go bar ([contributing](../contributing.md)).

`make test` runs the `./test` e2e package through
`test/e2e-parallel.sh`: one process per test, `E2E_JOBS` at a time
(default: three quarters of the CPU count, at least 1, at most 24),
slowest first by the durations every run merges into its cache;
`E2E_RUN=<regexp>` narrows it to matching tests.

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