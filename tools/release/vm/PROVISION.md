# Distribution VM — provisioning and channel tooling

Kit for the Polyforge distribution channel VM (plan-distribution v1 §9, v2 §4). Moved here from
`scratch/tasks/286-dist-vm/vm/` in dev.26 (lane A); that directory only keeps a pointer README.

| Item | Value |
|---|---|
| Machine | Alibaba Cloud Hong Kong lightweight server, 2 vCPU / 1 GiB / 30 GiB, 200 Mbps peak, unmetered traffic, BGP (non-China-optimised) |
| OS | Ubuntu 24.04 |
| IP | `<PF_RELEASE_VM_HOST>` (host key ED25519 `<PF_RELEASE_VM_HOSTKEY>`; both values live in the release config, `lib/config.sh`) |
| Names | `polyforge.silgrid.ai` (home page), `dl.polyforge.silgrid.ai` (downloads); Cloudflare DNS-only (grey) |

## Release order in `pf-channel`

The standalone Python helper orders `X.dev.N` before its anchor `X` (a release
or an RC); ordinary SemVer identifiers keep their order. The same key drives
live pointer/index checks and pruning. It is not a version admission check:
the kit admits versions (`lib/release-version.mjs`, the product's
`packages/shared/src/release-order.mjs`); the helper accepts any SemVer
version.

`tools/release/gen-release-order.mjs` emits the Python key into the standalone
helper and emits the JS comparator used by local staging and mirror preflight.
The VM needs only the helper, not Node, the generator or the cross-language
fixtures. Regeneration that changes the helper's bytes still changes the hash
checked by preflight.

## Channels

Three public channels, `release`, `rc` and `dev`, plus the kit's rehearsal channel `test`, all served from
`/srv/polyforge/dl/channels/<channel>/` at `https://dl.polyforge.silgrid.ai/channels/<channel>/` by the same Caddy
`dl` block (`files/dl-block.caddy`). One signing key (public half `dl/keys/dev.pem`, key id `dev-1a312310322d2bf5`)
signs every channel's envelopes; the envelope's `channel` field names the directory. pf-channel's `CHANNELS` and
pf-channel-ssh's `is_channel` list the four; `test` has no `latest` aliases.

Provisioning renders the whole Caddyfile from `files/Caddyfile.tmpl` and `files/dl-block.caddy`: a route added by hand
on the VM is replaced. The hand-added `handle_path /channels/rc/*` route serving `/srv/polyforge-public-rc/current`
(a one-off bridge for the first `rc` host) goes with the first provision of this kit, after which `/channels/rc` is
served from `/srv/polyforge/dl/channels/rc` like the other channels: provision only after the channel's content has
been published there through pf-channel, or the `rc` hosts see 404 until it is.

## Developer list (the site's dev entry)

The home page shows the dev channel's entry only to a visitor whose `#key=<AIHub key>` hashes (SHA-256, lowercase hex)
to a line of `/etc/polyforge/site/dev-channel-hashes` (apps/site/README.md). Caddy serves that file only at the exact
same-origin GET/HEAD path `/dev-channel-hashes`, `text/plain`, `Cache-Control: no-store`, read on each request (no
reload, no republish); a missing file answers 404 and hides the entry. The list is anonymously readable metadata,
**not authorization**: downloads on `dl` stay public.

- **Source.** The members of the `polyforge` project on the public AIHub: the `key_hash` of every unrevoked api key of
  every member (`GET /api/v1/projects/polyforge/key-hashes`, admin only; the AIHub stores only these hashes, so no key
  is ever asked for or handled). Adding a member, removing one or revoking a key changes the list at the next refresh.
- **Refresh.** `vm/refresh-dev-list.sh` exports the list with the admin key of the release config and writes it through
  `pf-dev-hashes` (below). `publish-vm` runs it once at the end of every publish to `release`, `rc` or `dev` (site-only
  runs included, never `test`); run it by hand right after a membership change or a revocation. A failed refresh fails
  `publish-vm` loudly but does not undo the publish: fix the cause, then `--resume publish-vm` retries only the refresh
  (`W/channel/published` marks the finished publish), or run the script by hand. Release config:
  `PF_RELEASE_AIHUB_ORIGIN`, `PF_RELEASE_AIHUB_ADMIN_KEY` (a 0600 file holding an admin's api key, sent only as the
  Authorization header on curl's stdin, never printed), `PF_RELEASE_VM_DEVLIST_KEY`; `DEVLIST_PROJECT` overrides the
  project (default `polyforge`). It prints the line count and the list's sha256 prefix, never the list or a key.
- **Writer.** `/usr/local/bin/pf-dev-hashes` (root-owned 0755, the kit's bytes) is the forced command of the
  developer-list key in root's `authorized_keys`: `from=<PF_RELEASE_VM_SSH_ALLOW_FROM>,restrict,
  command="/usr/local/bin/pf-dev-hashes"`. The key can do nothing else: the one accepted command is `write`; stdin is
  the list, every line exactly 64 lowercase hex digits ending in a newline, at most 262144 bytes (empty = no
  developers). It writes a temp file in `/etc/polyforge/site/`, makes it root:root 0644, syncs it and renames it over
  the list, then answers `ok <lines> <sha256>`, which the refresh compares with what it sent. Any other command and any
  format or size violation exits 2; every failure leaves the installed list as it was.
- **Boundaries.** The publishing account cannot write `/etc/polyforge/site/` (root-owned 0755, outside
  `/srv/polyforge/{site,dl}`); site staging, promote, revert and prune never touch it; provisioning creates the
  directory and installs the writer and its key line, never the list. No key plaintext or hash list belongs in a repo,
  a release upload, `/srv/polyforge/site`, `/srv/polyforge/dl` or a log.

## Owner steps (console)

1. Cloud account and Cloudflare account: MFA on. Cloud Assistant can run root commands from the console, so the cloud account is root on this VM.
2. Lightweight-server firewall: TCP 80, 443 from `0.0.0.0/0`; TCP 22 from `<PF_RELEASE_VM_SSH_ALLOW_FROM>/32` (the release machine) only.
3. Root login with the release machine's key (the public half of `<PF_RELEASE_VM_ROOT_KEY>`) — used for provisioning only.
4. Cloudflare DNS (all DNS-only, TTL Auto):
   - `A polyforge` → VM IP
   - `A dl.polyforge` → VM IP
   - `CAA polyforge` → `0 issue "letsencrypt.org"` (on the `polyforge` node, never on the apex: that would bind every `silgrid.ai` name)

## Agent steps

```
vm/provision.sh            # idempotent; rerun after any change in vm/files or vm/site; prints and checks helper sha256s
vm/vm-check.sh             # read-only; exit 0 = no FAIL (WARN allowed)
vm/channel-e2e.sh          # the S1 proof on the real VM, channel `test` only (see below)
vm/restore-from-mirror.sh  # a new VM's channel from the mirror (dev.31, below: Rebuild from the mirror)
vm/refresh-dev-list.sh     # the site's developer list from the public AIHub (above: Developer list); --dry-run prints
```

All of them read the VM, its host key, the hosts, the publishing account and the keys from the release config outside the
kit (`lib/config.sh`, template `config/release.env.example`: `PF_RELEASE_VM_HOST`, `PF_RELEASE_VM_HOSTKEY`,
`PF_RELEASE_VM_PUB_USER`, `PF_RELEASE_VM_PUB_KEY`, `PF_RELEASE_VM_ROOT_KEY`, `PF_RELEASE_VM_SSH_ALLOW_FROM`,
`PF_RELEASE_VM_DEVLIST_KEY`, the origins; the refresh also `PF_RELEASE_AIHUB_ORIGIN`, `PF_RELEASE_AIHUB_ADMIN_KEY`);
`provision.sh` passes the account name to `remote-provision.sh` (`PUB_USER`) and the developer-list key's public half
(`DEVLIST_KEY`), generating that key first when its file is missing. Root's ssh in `provision.sh` and
`restore-from-mirror.sh` (`vm/lib/root-ssh.sh`, dev.31) trusts only the pinned host key: ssh-keyscan's key must have
`PF_RELEASE_VM_HOSTKEY`'s fingerprint and goes into a known_hosts file of that run; no user ssh config, no agent identity
(the user's ~/.ssh is not read or written).

`provision.sh` first asks 1.1.1.1 for the `dl` name with `dig` (on the release machine) and stops before reaching the VM
when `dig` is missing, the query fails or there is no answer; only an answer other than the VM IP leaves the `dl` site
out (`dl enabled: 0`). It then refuses a changed host key, then on the VM:

- 1 GiB swap, `vm.swappiness=10`;
- Caddy from the official apt repo, held; `rsync python3 ufw chrony unattended-upgrades`;
- the publishing account `<PF_RELEASE_VM_PUB_USER>`: locked password, no sudo, the key `<PF_RELEASE_VM_PUB_KEY>` (its `.pub`)
  restricted to `from=<PF_RELEASE_VM_SSH_ALLOW_FROM>,restrict,command=/usr/local/bin/pf-channel-ssh`;
- channel tooling: `/usr/local/bin/pf-channel` and `/usr/local/bin/pf-channel-ssh` (root-owned 0755, the kit's bytes:
  provision compares the installed sha256 with `files/`), `/usr/bin/rrsync` (from the rsync package);
- the developer list's writer (above): `/usr/local/bin/pf-dev-hashes` (the kit's bytes, compared like the helpers) and one
  line in root's `authorized_keys`, `from=<PF_RELEASE_VM_SSH_ALLOW_FROM>,restrict,command="/usr/local/bin/pf-dev-hashes"`
  with the public half of `<PF_RELEASE_VM_DEVLIST_KEY>`; the file is rewritten through a temp file and a rename, every
  other line (the provisioning key's among them) kept byte for byte, an earlier line with that command replaced;
- `/srv/polyforge/{site,dl,dl/channels,pointers,latest}` owned by the publishing account, read-only for Caddy; `/etc/polyforge/site/` root-owned 0755 for the developer list; `incoming/` 0700; published files 0444;
- `/srv/polyforge/ledger.tsv` created once (header line) and made append-only with `chattr +a`: the publishing account can only append,
  not truncate, rewrite or delete it; only root can lift the flag;
- the placeholder `site/index.html` only when the site has none (a site published through pf-channel is never overwritten);
- Caddyfile (`files/Caddyfile.tmpl`, unchanged by S1): HSTS, nosniff, no `Server` header, GET/HEAD only, dotfiles 404,
  no directory listing, HTTP/1.1+2 only (UDP 443 closed), bare-IP / unknown-name requests get 404 or a refused
  handshake, access logs with IPs masked to /24 (v6 /48) kept 30 days; the `dl` site is added only once its DNS points
  here (an answer other than the VM IP; no answer stops provision, above); `*.json` no-cache, everything else immutable — exactly the channel's naming (pointers are `.json`, artifacts
  carry their version); stable `latest` URLs (below) answer 302 with no-cache;
- sshd drop-in `10-pf.conf`: root by key only, no password / keyboard-interactive, `MaxAuthTries 3`;
- the daily self-check (dev.31, below): `/usr/local/bin/pf-vm-selfcheck` (the kit's bytes, compared like the helpers),
  `pf-vm-check.service` rendered with `User=<PF_RELEASE_VM_PUB_USER>`, `pf-vm-check.timer` enabled, `/etc/pf-vm-check.env`
  (the hosts, dl enabled), and one run at once so the result is there before the timer's first;
- ufw mirrors the cloud firewall.

Rescue if SSH is lost (e.g. the dev machine egress IP changes): Cloud Assistant or VNC in the console, then fix the firewall rule and ufw.

## Channel tooling on the VM

The VM never holds a signing key and verifies nothing cryptographically: the dev machine signs (`envelope.mjs`, key on
stdin), verifies before upload, and verifies again over public HTTPS after promote. The VM enforces structure,
immutability and order.

```
/srv/polyforge/
  dl/channels/<release|rc|dev|test>/ served by Caddy (layout: plan v2 §4.1)
  site/                            served by Caddy (home page)
  incoming/<run>/                  uploads: PROMOTE.json + files/<root-relative path>
  ledger.tsv                       append-only: path sha256 kind version published pruned run
  pointers/<sha256>                every pointer/site content ever served (revert source); never served
  latest/<ch>/<series>             stable "latest" URL target: the bare file name the live pointer names (read by Caddy)
  latest/<ch>/mac.dmg              likewise for the DMG the live mac pointer names in `dmg` (absent without one)
  pf-channel.lock                  flock
```

### pf-channel-ssh (forced command, POSIX sh)

`SSH_ORIGINAL_COMMAND` is split on spaces with globbing off, never evaluated; only `[A-Za-z0-9._:/+=, -]`, ≤ 400
bytes; every word is checked against a fixed pattern for its position, then `pf-channel` gets them as argv.

| Command | Does |
|---|---|
| `rsync --server …` (not `--sender`) | `rrsync -wo -no-del /srv/polyforge/incoming`: upload only, no reads, no deletes |
| `ping` | `pong` |
| `status [--json] [--verify]` | text (vm-check) or JSON: pointers with versions, files with ledger sha256 (`--verify` rehashes), unknown files, site, incoming, ledger rows/sha/append-only, helper sha256s (pf-channel, pf-channel-ssh, pf-vm-selfcheck), the last daily self-check (JSON `selfcheck`: time, ok, failed), lock (used %; JSON also `disk_free_bytes`, the bytes the publishing account may still write, which publish-vm needs ≥ 2 × the upload + 1 GiB, dev.31) |
| `ledger` | the ledger, verbatim |
| `promote RUN --dry-run` / `--confirm VERSION` | see below |
| `prune CHANNEL --dry-run` / `--confirm SHA256` | plan v2 §4.3; SHA256 of the dry-run deletion list |
| `revert CHANNEL --snapshot - --confirm SHA256` | stdin: an earlier `status --json`; SHA256 of those bytes |
| `revert CHANNEL SERIES --to-version V --confirm V` | stop a bad release: the series pointer back to `manifest-V.json` |
| `purge-test --confirm test` | channel `test` only: delete its files (ledger rows kept) and its pointer contents |
| `drop-incoming RUN` | remove an upload |
| `refresh-aliases` | rebuild every `latest/<ch>/<series>` from the live pointers (promote/revert do this themselves) |

Anything else: exit 2, nothing runs.

### pf-channel (python3 standard library)

Exit codes: 0 ok, 1 refused with nothing changed, 2 usage, 4 failed after changing something (the dev machine then
reverts), 75 locked. Every writing verb holds the flock.

- **promote**: checks everything before changing anything — the upload is exactly the files PROMOTE.json lists (regular
  files, sha256 and size), every path matches the channel layout, envelopes are well-formed with the right channel/
  kind/version, a pointer is byte-identical to its `manifest-<v>.json`, every file a manifest references is in this run
  or already published with that sha256/size, a pointer only moves to a strictly newer version. An immutable name that
  exists (or ever existed, per the ledger) with other bytes refuses the whole run; the same bytes are skipped (resume).
  Then, in plan v2 §4.4 order (blobs → deps → base → bundle → installer → mac → android → index → site): immutables are
  hard-linked into place (`link(2)` never replaces a name) and made 0444; pointers and site files are written to a temp
  name and renamed over (old and new content kept in `pointers/`). One ledger row per change, fsynced.
  dev.31 (b8): PROMOTE.json may also name `remove`, site paths a page build no longer writes; each is deleted last,
  only when the ledger's last row for it is a write of the bytes on disk (pf-channel published it; the provisioned
  placeholder or a hand-placed file is refused), its content kept in `pointers/` (revert --snapshot restores it), one
  ledger row each (`pruned` = the time). A run may only remove (no items). An older pf-channel ignores `remove`: the
  helper sha256 check stops a dev.31 kit before it reaches one.
- **prune**: per (channel, series) keep the newest 5 versions ∪ live ∪ previous live; plus files the kept installers
  pin (base, deps) and blobs any kept bundle references (across arches). Never: `manifest.json`, `index.json`, files
  outside `dl/channels`, unknown names. Deletes manifests, then artifacts, then blobs; one ledger row each.
- **revert --snapshot**: every pointer of the channel back to the snapshot's bytes (from `pointers/`; a pointer the
  snapshot did not have is removed), plus the site files pf-channel itself wrote. A pointer is restored only while its
  `manifest-<v>.json` and referenced files are still published.

On local mirror copies, the native host series are `bundle/linux-amd64`, `bundle/linux-arm64`, and `bundle/darwin-arm64`, on `release` and `rc` only. For a `schema: 1`, `kind: native-host` manifest the helper derives `<version>/polyforge-host-<version>-<platform-slug>.tar` under that series. Promote and revert check the digest; prune retains the tar with its manifest. Stage and `verify-tree` still do the signature and archive layout checks, not this helper. No `latest` alias is added. The Darwin bundle is for use on the local Mac, not a remotely managed host or the `mac/` client artifact. Production publishing, rehearsal, and VM routing are unchanged.

### Stable "latest" URLs (owner 2026-12-03, lane LATEST)

`https://dl.polyforge.silgrid.ai/channels/<release|rc|dev>/<mac|android|installer|base/amd64>/latest` answers **302**
(`Cache-Control: no-cache`, absolute `Location`) to the versioned, immutable file the channel's signed live pointer
(`manifest.json`) names; **404** while that series has no live pointer; 405 for anything but GET/HEAD. Bundles have no
alias (their manifests name blobs, not one file), nor has base/arm64 (dev.31, MACSPLIT: the Mac's host image, which
only the Mac app downloads through its signed pointer). For people and browsers only: programs keep reading the signed
manifests and are unaffected.

The Mac DMG (owner 2026-12-03): a mac manifest may name, besides its zip `file`, the DMG of the same app as
`dmg: {file, size, sha256}` (`<name>.dmg` in the same `mac/` directory). pf-channel references it like the zip
(`refs_of`: promote needs it in the run or published with those bytes, prune keeps and deletes it with its manifest) and
derives `latest/<ch>/mac.dmg` from the live mac pointer's `dmg` (no `dmg` → no alias); Caddy (`dl-block.caddy`, snippet
`latest-dmg`) answers `/channels/<release|rc|dev>/mac/latest.dmg` with 302 to it, else 404; `.dmg` files are served as
`application/x-apple-diskimage`. vm-check checks it as the other aliases (or 404 and no VM alias while the live mac
pointer has no `dmg`). Order: provision this pf-channel and Caddyfile before the first release whose mac manifest has a
`dmg` (an older pf-channel accepts the upload but references only the zip, so prune would delete the DMG, and an older
Caddyfile has no `latest.dmg`, so the home page's DMG button would get 404).

The shared AIHub (polyforge#302, rc.1): series `aihub/amd64` and `aihub/arm64`, kind `aihub`. A manifest names the
AIHub's image archive (`file`, `polyforge-aihub-<v>-<arch>.tar.zst`) and its deploy package (`deploy: {file, size,
sha256}`, `polyforge-aihub-deploy-<v>.tar.gz`), both in the series directory; pf-channel references both (`refs_of`),
keeps them by the base rule (the newest five, live and previous live) and deletes them with their manifest. No latest
alias: the Mac app's 「升级…」 reads the signed pointer. Order: provision this pf-channel and pf-channel-ssh before the
first release that publishes them (an older pf-channel refuses their paths, so promote stops before anything changes).
Once the channel holds them, never put an older pf-channel back: its `status --verify` and promote refuse the unknown
paths. Going back means pruning the aihub series first.

- pf-channel derives `latest/<ch>/<series>` (bare file name, 0444) after every promote, revert and purge-test, and on
  `refresh-aliases`. It writes a name only when the live pointer is byte-identical to its `manifest-<v>.json`, fits the
  directory (channel, kind) and names a file the ledger records as published **with the pointer's sha256**, present
  with the pointer's size; otherwise the alias is removed and the verb exits 4 (1 when nothing changed). Temp name +
  `rename(2)`: a reader sees the old or the new name, never half of one; hard-linked copies (rehearse) keep theirs.
  No key, no signing, no signature check on the VM (the dev machine and vm-check verify the pointer's signature).
- Caddy (`files/dl-block.caddy`, snippet `latest`): a `file` matcher on the alias plus
  `redir … {file./srv/polyforge/latest/<ch>/<series>} 302`. The `{file.*}` placeholder is read on every request, so
  publishing never reloads Caddy and the publishing account needs no sudo; the forced command only gained `refresh-aliases`.
- vm-check: per channel and series, the alias answers `302 <dl>/channels/<ch>/<series>/<file>` with no-cache where
  `<file>` comes from the pointer verified with the public key; the file's bytes on the VM (`status --json --verify`)
  have the pointer's sha256; its https Content-Length is the pointer's size; the VM's alias file agrees. No pointer → 404.
- Tests: `test/channel/test_pf_channel.py` (class `Aliases`), `test/channel/test_latest_caddy.py` (real Caddy and the
  real Caddyfile in a netns), `test/channel/pipeline-test.sh` (alias on the fake VM and the mirror across publish,
  failed post-check revert, resume, snapshot revert, `refresh-aliases` through the forced command).

### Daily self-check (dev.31, B7)

`pf-vm-check.timer` (02:30 UTC, ±15 min, caught up after a day off) starts `pf-vm-check.service`: `pf-vm-selfcheck` as
the publishing account, read only (`ProtectSystem=strict`, its one writable place the StateDirectory
`/var/lib/pf-vm-check`). It checks what the VM alone can see: disk ≤ 70 %, Caddy active, each site's certificate on
127.0.0.1:443 (SNI, the system trust store) valid ≥ 14 days and the page answering 200 (dl only once its DNS points here),
the ledger append-only, every published file = the ledger (`status --verify`), no unknown files or leftover uploads
(WARN), a held lock (a publish running: WARN, files unjudged). FAIL lines go to the journal at err priority
(`journalctl -u pf-vm-check -p err`); the result is `/var/lib/pf-vm-check/last.json`, which `pf-channel status --json`
reports as `selfcheck` and `vm/vm-check.sh` turns into one line: FAIL when missing, failed, unreadable or older than 26 h.
The checks needing the dev machine (DNS, the pointers' signatures, the forced command, the helpers against the kit) stay
in vm-check. No alerting beyond that: the release session sees it at the next vm-check (gates step ⑤) or preflight.

### Rebuild from the mirror (dev.31, B6)

The mirror equals the VM after every publish, so a lost VM is rebuilt from it: a new machine with the owner steps above,
`vm/provision.sh` (the new host key in `PF_RELEASE_VM_HOSTKEY`), `vm/restore-from-mirror.sh` (`--dry-run` first), then
`vm/vm-check.sh` and the DNS records. The script checks the VM's three tools are the kit's, the mirror is clean (lock free,
every file = its ledger, nothing unknown) and the VM is fresh (empty ledger, no channel file; there is no --force), sends
a tar of the mirror's `dl/channels`, `dl/keys`, `site`, `pointers`, `latest` and `ledger.tsv` over root's ssh into
`files/remote-restore.sh` (owner the publishing account, files 0444, the ledger 0644 and append-only again; `dl/speedtest`
and `incoming/` stay as provisioned), and passes only when the VM's `status --json --verify` equals the mirror's (each
channel's pointers, files and unknown files, site, keys, latest aliases, the ledger's sha256). The ledger is the mirror's:
rows only the old VM had (the S1 `test` runs) are gone, harmless (test versions never repeat). Drill: a local container
standing in for a freshly provisioned VM (dev.31 RELTOOLS handoff); the drill on a real new VM is the owner's.

### Publishing from the dev machine

`R/lib/steps/{stage,rehearse,publish-vm,prune-vm}.sh` (README: 分发频道). The mirror `R/../mirror/root` runs the same
pf-channel and must equal the VM before and after every publish.

## S1 proof: channel-e2e.sh

`vm/channel-e2e.sh` (≈ 1 min) on the real VM, channel `test`, dummy artifacts signed by a throwaway key made in the run
(deleted at exit): v1 stage → rehearse → publish-vm → HTTPS download with sha256 → overwrite refused (stage and VM) →
v2..v6 → prune-vm keeps 5 → revert --snapshot to before v6 (VM and mirror, HTTPS shows v5) → the ledger only grew and
is `+a` → purge-test on VM and mirror → `channels/test` 404. Results in `<work>/summary.tsv`.

## Speed test (mainland, evening peak)

```
curl -o /dev/null -w '%{speed_download}\n' https://dl.polyforge.silgrid.ai/speedtest/test-100m.bin
```

Bytes per second; divide by 125000 for Mbps.
