# Development Bundle production wiring proposal

**This is an operator-reviewed VM/Caddy proposal, not an enabled publisher.**
The offline contract checker does not attest approval, gates, a remote host or a
successful deployment. No command in this document has been run against a VM.

## Evidence and the one approval

The existing distribution is **Alibaba Cloud Hong Kong lightweight VM + Caddy**,
not an established OSS bucket: `vm/PROVISION.md` identifies the machine and the
DNS-only download name, `vm/files/dl-block.caddy` serves `/srv/polyforge/dl`, and
`lib/steps/publish-vm.sh` transfers with rsync and invokes the SSH forced command.
The recorded rc.3 runbook says the VM kit remained unchanged from rc.2 and the
existing VM helper did not need reinstalling. These are source and archived
operating evidence, **not a fresh check of the server**. There is no OSS endpoint,
bucket, CDN transaction or ossutil release implementation in this kit.

Approve this exact, additional route and operation as one decision:

| Item | Proposed value (not yet deployed) |
|---|---|
| Existing service to reuse | Alibaba distribution VM, Caddy, `https://dl.polyforge.silgrid.ai` |
| New download prefix | `/channels/development/` — **not** `/channels/dev/`, `/channels/rc/` or `/channels/stable/` |
| Index | `https://dl.polyforge.silgrid.ai/channels/development/index.json` |
| Bundle pointers | `/channels/development/bundle/amd64/manifest.json`, `/channels/development/bundle/arm64/manifest.json` |
| Content files | `/channels/development/blobs/sha256/<sha256>` and versioned Bundle manifests |
| New VM data root | `/srv/polyforge-development` only, outside `/srv/polyforge` |
| Public filesystem view | `/srv/polyforge-development/download/development` → one verified release's `root/dl/channels/dev` |
| Publish operation | rsync an immutable prepared generation into the new root; verify; rename **one** symlink; HTTPS check; restore that symlink on failure |
| Trust | separate Ed25519 **public** PEM and independently confirmed `devbundle-<SPKI hash prefix>`; never the old public channel key |
| Scope | only both Bundle architectures and their signed index; no site, installer, image, app, APK, AIHub deployment, auth proxy or download authentication |

Owner must supply/confirm **one public approval record**: the above target and
operations, the frozen commit and version, the approved development public PEM
and its pin, and an approval reference. The release operator retains the private
key outside the repository and passes it on stdin; no agent needs its contents.
Do not generate a production key merely to complete a form. The existing VM
login, host-key pin and publisher identity remain operator-managed: this proposal
neither discovers nor replaces them. A new transport identity/account is an
operator provisioning choice, not a value guessed here.

## Cross-component identity and path

DIST keeps `keyName=devbundle` and requires exactly
`devbundle-<first 16 lowercase hex of SHA-256(SPKI DER)>`. This is separate
from the old public signing key; neither a second key-name alias nor a relaxed
signature check is proposed. The inspected FIRST-UPDATE candidate's
`apps/workstation/boot/dev-channel-pin.mjs` still compared against `dev-…`:
that candidate does not consume DIST output correctly. DEVCH owns the exact
consumer correction and an integration test using actual `dev-bundle-local`
output. This document does not claim that cross-component test has passed.

The inspected consumer also requires `/channels/<independent-name>` and
explicitly rejects `/channels/dev`. Therefore the **proposed public prefix is
`/channels/development`**, mapped to the existing local `download/development`.
The latter is a filesystem view, not a proposed URL. This avoids another host
path relaxation; both source and consumer must use the same approved public
record. Do not point the consumer at the internal generation's logical dev path.

## Non-secret input contract

Explicit JSON file, no default path, no environment expansion, no secret fields:

```json
{
  "schema": 1,
  "transport": "alibaba-vm-caddy",
  "origin": "https://dl.polyforge.silgrid.ai",
  "prefix": "/channels/development",
  "vmRoot": "/srv/polyforge-development",
  "publicKeyPem": "<approved Ed25519 PUBLIC KEY PEM>",
  "keyId": "<independently confirmed devbundle-…>",
  "version": "0.3.0-rc.4.dev.1",
  "commit": "<40 lowercase hex frozen commit>",
  "approvalRef": "<owner approval record>"
}
```

```sh
node tools/release/lib/dev-target-contract.mjs "$PUBLIC_APPROVAL_JSON"
```

Exit 0 means **contract-valid-not-authorized**, never ready or published. Exit 1
prints no wiring JSON. The checker rejects the old paths, another origin, OSS,
a changed root, wrong/public key pin, missing approval, private-key PEM and extra
fields. If the target must differ, review a new proposal rather than override
this check. G1–G8, real OCI and migration evidence are separate records, not
booleans to self-assert in this contract.

## Minimal provisioning, after approval only

The existing `pf-channel-ssh` is **not reusable unchanged**: it unsets
`PF_CHANNEL_ROOT`, fixes uploads at `/srv/polyforge/incoming`, and dispatches the
old helper. Do not send new development uploads through it. Do not rerun the old
provision script as a shortcut; it manages the existing Caddy file and account.

An authorized operator prepares a separate publisher-owned data root (substitute
an approved account for `DEV_PUBLISHER`); the old root's ownership, ledger and
files are untouched. This is a trusted operator workflow, **not a new unrestricted
SSH endpoint for agents**. If automation needs a forced-command wrapper, that
wrapper and its restricted account require a separate implementation/review.

```sh
install -d -m 0755 -o "$DEV_PUBLISHER" -g "$DEV_PUBLISHER" \
  /srv/polyforge-development \
  /srv/polyforge-development/releases /srv/polyforge-development/download
install -d -m 0700 -o "$DEV_PUBLISHER" -g "$DEV_PUBLISHER" \
  /srv/polyforge-development/incoming /srv/polyforge-development/state
```

Install the approved **public** PEM as a root-owned readable
`/srv/polyforge-development/development.pem`. Install the frozen kit plus
`packages/shared/src/release-order.mjs` and
`apps/workstation/channel/envelope.mjs` at an operator-owned read-only
`$VERIFY_REPO`; verification uses Node 24, Python 3 and standard shell tools,
not npm installation. Existing VM provisioning does not install Node: supplying
this verifier runtime is a real provisioning action requiring this approval.

Add the following route **inside the existing download host block**, before its
fallback `file_server`. Keep `hardening`, TLS, logs, all existing routes and the
old root intact. Back up the existing Caddyfile, run `caddy validate` on the
candidate, and reload only if it passes. Do not overwrite it with this fragment.

```caddyfile
handle_path /channels/development/* {
	root * /srv/polyforge-development/download/development
	@devmeta path *.json
	header @devmeta Cache-Control "no-cache"
	@devblob path /blobs/sha256/*
	header @devblob Cache-Control "public, max-age=31536000, immutable"
	file_server
}
```

No directory browsing, upload method, proxy or credential check is added. The
outer hardening continues to reject non-GET/HEAD and dotfile requests. Validate
this additive route with the exact installed Caddy version before production;
this lane has not executed a Caddy reload or remote HTTP probe.

## Exact first-publication sequence after prerequisites pass

1. Freeze `F` from the contract. Produce actual two-architecture Bundle output
   from F; retain evidence for full G1–G8, real OCI, migration and rollback on the
   same candidate, and the server-before-client requirement where applicable.
   This lane's synthetic component files are not installable Bundles.
2. On the release machine, derive variables from the approved public record;
   check the output and independently compare its pin, then run:

```sh
node tools/release/lib/dev-target-contract.mjs "$PUBLIC_APPROVAL_JSON"
R="$VERIFY_REPO/tools/release"
V=0.3.0-rc.4.dev.1
"$R/dev-bundle-local.sh" init "$W" "$APPROVED_PUBLIC_PEM" "$APPROVED_KEY_ID"
"$R/dev-bundle-local.sh" stage "$W" "$V" "$BUNDLE_OUTPUT" < "$OPERATOR_SIGNING_PEM"
"$R/dev-bundle-local.sh" promote "$W" "$V"
SOURCE=$(readlink -f "$W/download/development")
(cd "$SOURCE" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$W/$V.files.sha256"
```

3. The operator serializes **all** new-root uploads and activations, saves a hash
   inventory of the old `/srv/polyforge/dl/channels/{dev,rc,stable}` and the old
   symlink (absent on first publication). Use the existing operator-approved SSH
   transport with its explicit host-key pin, **not** the old publishing forced
   command. Upload `SOURCE/` only to:
   `$D/incoming/$V/$LAYOUT/dl/channels/dev/`, where
   `D=/srv/polyforge-development` and `LAYOUT=root`.
   Also transfer the locally produced `$W/$V.files.sha256` to the operator's
   private `$D/state/$V.expected.sha256`; record and compare that file's SHA-256
   on both ends over the pinned SSH transport. Do not derive this inventory from
   the received directory itself. Do not transfer private keys, workspace records or an entire worktree. The
   transport command is ordinary `rsync -a -- SOURCE/ HOST:INCOMING/`; `HOST`
   and its identity/pin come from the operator, not this document.
4. On the VM, under that same exclusive operator window, execute the following
   as the separate publisher (the staged input remains private until checked):

```sh
D=/srv/polyforge-development
LAYOUT=root
CANDIDATE="$D/incoming/$V"
test ! -e "$D/releases/$V" || exit 1
node "$VERIFY_REPO/tools/release/vm/lib/stage.mjs" verify-tree \
  --root "$CANDIDATE/$LAYOUT" --channel dev \
  --envelope "$VERIFY_REPO/apps/workstation/channel/envelope.mjs" \
  --public-key "$D/development.pem"
node "$VERIFY_REPO/apps/workstation/channel/envelope.mjs" verify \
  --public-key "$D/development.pem" --key-id "$APPROVED_KEY_ID" \
  --kind channel-index --channel dev --version "$V" \
  "$CANDIDATE/$LAYOUT/dl/channels/dev/index.json" > "$D/state/$V.index.json"
jq -e --arg v "$V" '.live == {"bundle/amd64":$v,"bundle/arm64":$v}' "$D/state/$V.index.json"
for ARCH in amd64 arm64; do
  node "$VERIFY_REPO/apps/workstation/channel/envelope.mjs" verify \
    --public-key "$D/development.pem" --key-id "$APPROVED_KEY_ID" \
    --kind bundle --channel dev --version "$V" \
    "$CANDIDATE/$LAYOUT/dl/channels/dev/bundle/$ARCH/manifest.json" > "$D/state/$V.$ARCH.json"
  jq -e --arg p "linux/$ARCH" '.platform == $p' "$D/state/$V.$ARCH.json"
done
test -z "$(find "$CANDIDATE" -type l -print)" || exit 1
(cd "$CANDIDATE/$LAYOUT/dl/channels/dev" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$D/state/$V.actual.sha256"
cmp "$D/state/$V.expected.sha256" "$D/state/$V.actual.sha256"
chmod -R a+rX "$CANDIDATE"
mv -T "$CANDIDATE" "$D/releases/$V"
PREVIOUS=$(readlink "$D/download/development" || true)
printf '%s\n' "$PREVIOUS" > "$D/state/$V.previous"
ln -s "../releases/$V/$LAYOUT/dl/channels/dev" "$D/download/.next-$V"
mv -Tf "$D/download/.next-$V" "$D/download/development"
```

Run with `set -euo pipefail`, a held `flock "$D/state/publish.lock"`, and explicit
`V`, `APPROVED_KEY_ID`, `VERIFY_REPO` from the reviewed plan. The transferred tree
must contain exactly the locally verified channel files. The existing verifier
alone is **not** a complete upload validator: it must not be used to approve an
empty directory or extra files. First publication is covered here; subsequent
exports must retain old immutable manifests and blobs so concurrent readers do
not lose objects when the pointer moves. Never prune in the first publication.

5. Fetch index and both manifests from the approved public `/channels/development/` URL,
   compare their raw bytes with SOURCE, independently verify against the approved
   pin, fetch every referenced blob and compare its size/hash. Compare the old
   public channel inventories before/after. Do not declare success from `200`
   alone. If any check fails, under the same lock restore `PREVIOUS` through a
   temporary link + `mv -Tf`; on first publication with no previous link,
   `unlink "$D/download/development"`. The concrete restore commands are:

```sh
PREVIOUS=$(< "$D/state/$V.previous")
if [ -n "$PREVIOUS" ]; then
  case "$PREVIOUS" in ../releases/*/"$LAYOUT"/dl/channels/dev) ;; *) exit 1 ;; esac
  test -d "$D/download/$PREVIOUS" || exit 1
  ln -s "$PREVIOUS" "$D/download/.restore-$V"
  mv -Tf "$D/download/.restore-$V" "$D/download/development"
else
  unlink "$D/download/development"
fi
```

   Retain release objects and logs, then repeat public checks for the restored
   pointer. Do not alter `/channels/dev`.

This is an executable operator sequence with deliberately explicit manual
approval and transfer validation checkpoints, **not an implemented remote
publisher**. Before activating a real pointer the operator must validate the
remote runtime, route, inventory, free space, permissions and rollback commands.
Approval does not turn the existing `dev-release.sh` refusal into a bypass;
a future automatic production entry must encode these same checks.
