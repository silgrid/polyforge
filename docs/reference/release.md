# Release, build and test

How a release is cut, what the build and test surface is, and where each
authority lives. The [concepts page](../concepts.md) defines the terms
(bundle, lane, gate); the unattended-mode policy that releases never
merge unattended is there too. Where this page says "the daemon", it means
the station, not a second process. The release ticket's butler coordinates the
release sessions; repository procedures own the release and deployment.

## Polyforge release version order

The strict product-release comparator is separate from the one used for
third-party tools. A signed payload uses the bare version; a Git tag adds
exactly one lowercase `v`. Neither form accepts whitespace, build metadata
or leading zeroes in numbers. A bare version is at most 128 characters.

Compare the three core numbers first. Within a core, the per-core ranks are
pre-releases (including the two-part `-dev.N` line, `-gmi.N` and `-rc.N`) 0,
date-form development versions `X-dev.YYYYMMDD.N` 1, development builds
`X.dev.N` 2, and the stable version 3. Serials are compared as exact
integers. The proposed migration bridge `0.3.0-rc.3.1` sorts after
`0.3.0-rc.3`; it is not a general extra numeric segment.

All pre-releases of a core sort below its date-form development versions,
which sort by date and then `N`, below its `X.dev.N` builds, below the
stable version. The two-part `X-dev.N` form stays an ordinary pre-release.
An `X.dev.N` version sorts immediately before its anchor `X`, with `N` a
positive integer in ascending order for a shared anchor. The anchor is an
`-rc.N` or stable version. For example:

```
0.3.0-rc.3 < 0.3.0-rc.3.1 < 0.3.0-rc.4.dev.1 < 0.3.0-rc.4 < 0.3.0-dev.20261217.1 < 0.3.0-dev.20261217.10 < 0.3.0-dev.20261218.1 < 0.3.0.dev.1 < 0.3.0
```

The dependency-free implementation is `packages/contract/src/release-order.mjs`.
Other runtimes can test against `conformance/tables/release-versions.json`.
Local staging directly imports this comparator, and the release kit's
version admission and order (`tools/release/lib/release-version.mjs`: which
`--version` a run accepts, and the preflight's "newer than everything live on
the channel") use the same module. The distribution VM's standalone
`pf-channel` uses a separate Python runtime key generated from the same rule
source as JS (`tools/release/gen-release-order.mjs`), which also generates
the Go copy that picks the latest release tag for the upgrade notes
(`internal/docfrag/releaseorder.go`). The shared vectors
verify versions its existing grammar already admits; they do not generate
the rule. `.polyforge/deploy.sh`, which
runs on the AIHub's server where there is no node, carries an awk port
(`VORD_AWK`) that orders every comparison it makes — target against the
running version, the downgrade refusal and which `deploy/sql/<version>`
directories are candidates — and is tested against the shared vectors.
Third-party comparisons are separate.

## Release flow

A release is a work item on the [release lane](../../workflows/release/LANE.md).
Only the release lane cuts a formal version or an rc; `develop` and `epic` never
release or deploy, and `integrate` publishes only a dev version, as the
repository's `.polyforge/release-dev.md` says. A release is its
milestone's version ticket ([`pf file release`](../../skills/polyforge/verbs/file.md)):
a person files it, `pf file release check <id>` judges its gate, and a
project maintainer's `pf file release confirm <id>` binds it to the release bundle and makes it ready —
nothing else binds that bundle (or ask the routing skill: "release" /
"deploy" / "发版"). If the goal names a bump (`major`, `minor`, `patch`) it
is passed verbatim to the repo's procedure; otherwise the repo default
applies.

The butler uses `pf run release-object --project <project>` to resolve the
latest finished integration batch on the default branch. Check `ok`, the
branch, `batch`, the complete `main` pins and the known-red verdict. Pass
those facts to the release session in its note. Never pick an older green
batch or the current branch head. A batch red only for known failures
needs `new_red: false` **and** each failure fixed or explicitly waived with
permission still in effect. Keep the owner's actual words with any exception.

1. **Release.** Check the pinned checkout, procedure contract and deploy
   preflight. Include, on a first run, a read of the README, install and
   upgrade docs against the changes since the previous release tag.
   Only an explicit 【照发】 naming the document and line in the ticket's
   `## 已定` section settles a mismatch. Otherwise stop; do not edit
   the documents in the release step. The agent runs the repository's
   release script (`[bump] --pins <file>`) in its session, recording
   `release` evidence with `pf step run --heavy`.
2. **Verify.** An independent session checks the published version against
   the pinned commits and complete asset set (the script's `--verify <version>`).
   Require `release-verify` evidence. A handoff alone is not proof.
3. **Deploy.** Deploy only the verified version, using the project's own
   procedure. Use a heavy slot for the deploy command within the step's
   60-minute budget. Skip this step if the project has none.
4. **Wrap.** Record the batch, version, verification and outcome for each
   target. Each decision cites the underlying evidence on the ticket.

Stop on failure. On recovery check the batch, published artifacts and deploy
progress before repeating an action. A claimed version is never burned:
when the pinned commit already carries exactly one release tag `V`,
verify it. Adopt a complete release without republishing it. For an
incomplete release, resume that version, keeping matching artifacts and
publishing only the missing ones. Never cut another version of the same
pinned commit or overwrite a published asset. A deploy retry must use the
same verified version.

Per-repo procedure contract (the repo owns the procedure; the bundle
only dispatches):

- `release.sh [bump] --pins <file>` in `.polyforge/` releases the green
  integrate batch's pinned commit of this repo (the pins file is the
  batch's whole group, `{batch, repos: {<name>: <sha>}}`; the clone must
  sit at its repo's pin, and the pin must be on the origin default
  branch's history - a pinned commit the branch has moved past still
  releases; the lane requires `--help` to declare `--pins`), exits
  non-zero on any failure, and
  prints `version=<tag>`, `commit=<sha>`, `notes=<location>` lines at the
  end.
- `release.sh --verify <version>` is a read-only audit of a
  published release (format, ordering, artifacts, integrity); exit 0
  only if all pass.
- `.polyforge/deploy.sh <version> --confirm <version>` deploys exactly
  that version; production ends on it or rolled back, rollback exits
  non-zero.

This repository carries no such release script: its rc and formal versions, like its dev builds, go to
[the distribution channels](#the-distribution-channels-release-rc-dev), and the shared AIHub is upgraded from there.

## The shared AIHub

The shared AIHub ships before the host Bundles of the same release. There is one procedure for each job:

- **Publish.** `tools/release/dev-release.sh` builds the image and the deploy package for both architectures and
  publishes them on the run's channel ([procedure](../../tools/release/README.md)). It tags the commit `v<version>`
  locally; push the tag yourself. Nothing else publishes an AIHub.
- **First install.** The server needs root, Docker with the compose plugin, python3 (SQLite 3.35 or newer), zstd,
  rsync, flock and curl.
  1. Read `https://dl.polyforge.silgrid.ai/channels/<channel>/aihub/<arch>/manifest.json` (its `payload` is base64
     JSON), and download the `file` and the `deploy.file` it names from the same directory; compare their sha256.
  2. `zstd -dc <file> | docker load`, then `docker tag <the name it prints> polyforge/aihub:v<version>`.
  3. Unpack the deploy package and copy its `docker-compose.yml` to a directory of its own. Set `image:` to that tag
     and `<your-data-dir>` to an absolute path: an upgrade refuses a named volume. Start it with
     `docker compose -p <project> up -d`.
  4. Copy the first admin's key from `<your-data-dir>/bootstrap-admin.key`, then delete the file.
- **Upgrade.** The Mac app's Settings › AIHub 「升级…」 (below).
- **Go back.** An upgrade that fails goes back by itself. After one that succeeded, run the commands its log ends with,
  under `/var/lib/polyforge-aihub-upgrade/runs/`: when it applied upgrade SQL, stop the AIHub and run the
  `rollback.sql` files the log names first, newest first, one transaction each. There is no downgrade command.
- **Copy a backup off the server.** An upgrade leaves its backup on the server only. Afterwards run
  `tools/aihub-backup.sh <ssh target>:<backup dir> <local dir>`, with the `server backup` directory of the log's
  summary. It compares every file on both sides and checks the database; it deletes no older copy.

The upgrade runs `./deploy.sh <version> --on-server --package <dir>`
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
Bundle channel release it recorded (`sql_frozen`): the script has no git
to compare them again. A running pre-release must be one of the
package's `released-versions`. `/data` must be a bind mount, and
`BACKUP_KEEP` comes from `<compose dir>/.deploy.keep` (`all` or a number;
default 3). The mode only upgrades. One lock, `<compose dir>/.deploy.lock`,
keeps two upgrades from running at once, and the plan is printed once more as `@plan<TAB><key><TAB><value>`
lines (`from`, `to`, `sql`, `backup`, `prune`).

### What deploy.sh relies on

- **Lock.** `flock -n <file> sh -c 'echo LOCKED; exec cat'` holds it as long as that `cat`'s stdin is open: there is
  no pid file to clean.
- **What it keeps.** The old binary as `<root>/aihub-bin-<old version>-<time>` and the backup as
  `aihub-backup-<version>-<time>`, beside the data directory. A backup gets its `.verified` file once
  checked; one without it is never pruned.
- **What the backup leaves out.** `slack.json` (the Slack Tokens) and `jira.json` (the Jira app's Client Secret and
  everybody's Jira login) in the data directory. A rollback leaves the data directory alone, so both stay; whoever restores a backup by
  hand connects [Slack](../install.md#connect-a-teams-slack) and [Jira](../install.md#connect-a-teams-jira) again.
- **Backup check.** Every active memory in the snapshot carries its content; otherwise the deploy stops with nothing
  changed.
- **Upgrade SQL** runs one transaction per script. When running it fails, the version's probe runs
  again and a script it reports as applied gets its `rollback.sql` too. Tables with `expected_deltas` are counted
  before and after the SQL inside the window; the count after it is the baseline from then on.
- **Compose file.** Only the aihub service's image, `build:`, `stop_grace_period` and the like change. Compose never
  builds the image, so recreating the container cannot bring the old binary back.
- **Rollback image.** The running container's image is reused by its ID, only
  when the version it prints is the old one; otherwise the deploy stops before any change.
- **The new image** is taken by `package.json`'s `imageId`, or `manifestDigest` under a containerd image store:
  the two stores name one image differently. The name inside the archive is never used and is removed after the load.
  The Mac app writes `package.json` (`version`, `arch`, `imageId`, `manifestDigest`, `archive`) from the signed
  envelope.
- **Version probe.** A version counts as read only when the output's last word has the shape of a release tag; else
  the error quotes the output.

### Domain and HTTPS (域名与 HTTPS)

A shared AIHub is served at a domain over HTTPS by a Caddy container beside
it, set up once by hand; no script writes or checks it. An upgrade recreates
only the AIHub's service, so the front, its certificates and its settings stay
as they are.

1. Add the domain's DNS `A` record pointing at the server's public address,
   and open ports 80 and 443 to the internet.
2. Add this service to the compose file the AIHub was started from, under
   `services:`, after the AIHub's. It must be that same file: `deploy.sh`
   refuses an AIHub whose project has more than one.

```yaml
  aihub-https:
    image: docker.io/library/caddy:2.10.2-alpine@sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d
    container_name: aihub-https
    restart: unless-stopped
    ports: ["80:80", "443:443", "443:443/udp"]
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - ./aihub-https/data:/data
      - ./aihub-https/config:/config
```

3. Write `Caddyfile` beside the compose file, with your domain and the AIHub's
   service name:

```
aihub.example.com
reverse_proxy aihub:8080
```

4. Start it with the project name the AIHub runs under (`docker compose ls`
   lists it): `docker compose -p <project> up -d --no-deps aihub-https`. Caddy
   gets the domain's certificate and renews it by itself, and answers plain
   HTTP with a redirect; `docker logs aihub-https` says why when it cannot.
   The certificates are kept in `aihub-https/data`.
5. Once `https://<domain>/` answers and every host points at it, close the
   plain port to the outside: change the AIHub's `ports` to
   `["127.0.0.1:8080:8080"]` and run
   `docker compose -p <project> up -d --no-deps aihub` (seconds of downtime).
   Keep the port on the loopback address: an upgrade checks the AIHub there.

### Upgrade SQL

The upgrade-SQL plan of a deploy is the `deploy/sql/<tag>` dirs in
(running, target] by plain SemVer precedence, together with the schema the
target carries: every `deploy/sql/<version>` dir of the target's own tree
that sorts after the running version, each version once,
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

A `deploy/sql/<version>` dir must pass both executors, `deploy.sh`'s and
`pf aihub migrate`. A data change an older AIHub cannot read ships as one even
when no column or table changes — a new value in an existing column, a new memory
type, a stored shape an older reader rejects. A rollback to an older Bundle keeps
the built-in hub's data only when the older AIHub refuses a store it cannot read,
and its one signal is `aihub-schema-newer`, a version in `schema.json` it does not
embed.

**A `deploy/sql/<version>` dir is frozen from the first tag whose tree
carries it — a dev or rc tag included.** Its probe is structural, so a
store that took the shipped `upgrade.sql` would read an edited one as
applied and the new binary would run without the change. The release kit
compares every dir with each shipped version's and refuses a
difference; a fix ships as a new version dir. A
comment or whitespace change is a difference too. The retired internal
`v2.4.0` … `v2.20.x` dirs are outside the freeze; the local gate's
`Q.sql-frozen` runs `sql_frozen` on every commit at merge time, so an edited shipped dir is refused before it
merges.

A suffixed release version `vX.Y.Z-<name>.N` is ordered by SemVer 2.0
precedence wherever `deploy.sh` compares versions — its
upgrade-only check and its upgrade-SQL plan: the core numerically,
then a pre-release below its core release, pre-release identifiers one by
one (numeric ones as numbers and below alphanumeric ones, alphanumeric ones
in ASCII order, a shorter prefix first). So `v0.3.0-<name>.9` →
`v0.3.0-<name>.10` → `v0.3.1-<name>.1` are upgrades, `v0.3.0-<name>.2` →
`v0.3.0-<name>.1` and `v0.3.12` → `v0.3.0-<name>.1` are downgrades, and
`deploy.sh`'s SQL plan for (running, target] follows the same order. A
running version that is not a release tag (`dev`) has nothing to compare:
`deploy.sh` refuses when it cannot read a release tag from the running
aihub.

## The distribution channels (release, rc, dev)

Hosts and the shared AIHub take their software from the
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
`tools/release/dev-release.sh --channel release|rc|dev` publishes to any of
them; only the target directory differs (`--channel` has no default; the
home page is <https://polyforge.silgrid.ai>, with download sections for
`release` and `rc` only; the dev channel, including its Android APK at
`https://dl.polyforge.silgrid.ai/channels/dev/android/latest`, is not shown
on the home page). Every version the run accepts and the order it checks against what
is live follow the release order above: `0.3.0-rc.N`, a development build
`0.3.0-rc.N.dev.M` (before `0.3.0-rc.N`), a date-form development version
`0.3.0-dev.YYYYMMDD.N` (after every `0.3.0` pre-release, before
`0.3.0.dev.M` and `0.3.0`), `0.3.0`.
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
[tools/release/README.md](../../tools/release/README.md) (in Chinese).

A release rehearsal, `dev-release.sh full --rehearsal`, runs the same
steps through `rehearse` and then puts Docker back and deletes its key: it
publishes the `test` channel only, signs with a key made for the run (the
release's private key is never read, and nothing it signs verifies on a
host), never contacts the distribution VM, reads the release state
and artifacts through copies, writes no handoff and never resumes.

The host Bundle supplies the shipped built-in lanes; a host upgrade updates them without overwriting local edits.

The Bundle channel carries the shared AIHub too: the bundle and full runs build its image per
architecture around the same `aihub` the Bundle's built-in AIHub ships
(release gate 2 compares them) and publish `aihub/amd64`, `aihub/arm64` —
the image archive and the deploy package under one signed envelope — for
the Mac app's 「升级…」 above.

A deploy deletes a backup only by name: step 5
keeps `BACKUP_KEEP` verified `aihub-backup-*` directories on the server
(default 3; `all` keeps every one), and when the plan would delete any, the plan —
`--dry-run` included — lists them with the exact `--confirm-prune
<name>,...` flag, and a real deploy refuses before any change until that
flag names each one; step 5 then deletes only directories of that
confirmed plan. The plan also names the
AIHub's own snapshots under `<data>/backups` that the next backup would
remove (the AIHub keeps the newest `--backup-keep`, default 3); the deploy
itself takes and removes none.

## The test gate

Integration supplies the test evidence. The release procedure verifies the
pins and audits dependencies; it neither runs a second full gate nor treats
a green tag as proof that a different tree passed.

- **Plan.** In the full-gate session use `pf step plan --tier full` at the
  pinned heads. The planner reads `.polyforge/verify-scope.conf`, including
  group declarations, and returns commands, working directories and
  diagnostics. A group name is present only when a group is declared
  (the repository's grouping convention).
- **Run.** Execute each command with `pf step run` and the lane's evidence
  label. Take a heavy slot for heavy commands; run one the plan marks
  exclusive with `--exclusive`. A tracked
  `.polyforge/Dockerfile.verify` adds explicit Docker build and run commands;
  the planner does not run them, maintain cache volumes, reap expired
  containers or set resource limits. A missing prerequisite or incomplete
  run is not a pass. Host-only checks can differ from the container
  (a Docker client that only the host has). `make test` remains a developer target.
- **Judge.** Inspect every exit, log and head. Use the integration lane's
  isolation and attribution rules for failures. The local gate lists the
  tests it found flaky in its run directory's `flaky.tsv`; without `--strict`
  it passes with them (including `--release`), while `--strict` fails
  (used with `--release --strict --no-reuse` before rc and formal releases),
  and only a dev version is released with them. Record known reds and their
  settlement, not just a summary colour. The batch record, not a plan digest
  or tag, identifies the verified commits. `pf run wrap` pushes the
  `green/<UTC day>-<n>` tag of a green batch.

## Build and test

```
make check     # build + vet + fmt + xrefs + test, all packages
make test      # unit packages, then the e2e suite in parallel (a developer subset)
# In the integrate session: pf step plan --tier full, then pf step run for each command.
make xrefs     # design-doc cross-references only
go build ./...
go test ./... -timeout 20m  # the same, e2e suite serial (over go's 10m default)
npm ci                # the npm workspaces (apps/desktop, apps/station, packages/*), one root lockfile
npm run check         # typecheck + test:unit + test:station + make aihub-check
make aihub-check      # go build/vet/gofmt/test over cmd/ and internal/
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
step; `tools/test-station.sh segfetch site` runs
only the suites named, and its summary gives each suite's exit code and
seconds). On 8 CPUs or more it runs segfetch (segfetch.sh under dash and
bash at once) beside the other suites; each suite's output goes to a log as it
runs and is printed whole when that suite ends, and an interrupt or a
timeout prints what the unfinished suites said so far and ends every
process they started. `TEST_STATION_SERIAL=1`, or fewer than 8 CPUs, runs
them one after another with live output.
`tools/netns-run.sh` needs root; `PF_NETNS=0`
runs without the namespace, where the channel and site suites refuse to
run beside a default route. `npm run build:pf` bundles the TypeScript
`pf` CLI (`apps/pf`) into one JavaScript file,
`apps/pf/dist/bin/pf` by default.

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
message when python3 is missing:
run `make xrefs` whenever a change touches the design docs.

Opt-in tests (skipped with a clear message unless their variable is set):
`POLYFORGE_TEST_SYSTEM_INSTALL=1` runs the installer scenarios, which
write `/usr/local/bin/pf` (disposable hosts only).

Minimal external dependencies: pure-Go SQLite (modernc.org/sqlite),
yaml.v3, jsonschema, klauspost/compress, coder/websocket, x/sys.

## Contributing and change coverage

Change coverage is tiered by a change's behavior face, and the
disciplines that govern when new coverage must be added, live on the
[contributing page](../contributing.md).