# Final-path Bundle delivery: explicit single-host handover

The existing Alibaba Cloud Hong Kong service is a VM with Caddy, rsync and
Python (`vm/PROVISION.md`, `vm/files/dl-block.caddy`), not an OSS implementation.
This kit never logs in or uploads by itself. The operator executes these local
filesystem commands on the release machine or on the VM after explicit approval.
No actual deployment, migration or production key is implied by this document.

| Final URL | Signed payload.channel |
|---|---|
| `/channels/dev` | `dev` |
| `/channels/rc` | `rc` |
| `/channels/release` | `stable` |

`release` is a URL name, not a new signed ID. This publisher handles only the
double-architecture development Bundle. It does not publish rc/stable, rewrite
old envelopes or change their signature checks. The development key ID remains
`devbundle-<first 16 hex of SHA256(SPKI DER)>`, distinct from the public key.

## One operator-supplied material set

Supply **one public release contract JSON plus the corresponding verified
Bundle directory**. Private signing material stays with the signing operator;
only that operator passes it on stdin to the existing local distributor.

```json
{
  "schema": 1,
  "transport": "alibaba-vm-caddy",
  "origin": "https://dl.polyforge.silgrid.ai",
  "prefix": "/channels/dev",
  "vmRoot": "/srv/polyforge-development",
  "publicKeyPem": "<approved Ed25519 PUBLIC KEY PEM>",
  "keyId": "<independently confirmed devbundle fingerprint>",
  "version": "0.3.0-rc.4.dev.1",
  "commit": "<40 lowercase hex frozen source commit>",
  "approvalRef": "<operator approval record>",
  "handover": {
    "hostCount": 1,
    "migrated": true,
    "legacyEntryUnused": true,
    "legacySha256": "<snapshot result below>",
    "migrationEvidence": "<signed manual migration and host check record>",
    "rollbackEvidence": "<matching volumes and verified rollback record>",
    "gatesEvidence": "<same-candidate full gate and real artifact record>"
  }
}
```

All references are non-secret record identifiers, not private file contents.
Missing, false or malformed confirmations fail **before** target creation or
activation. The tool cannot establish that a human assertion is truthful:
the operator must review the referenced evidence and commit/artifact association.
Do not write `true` merely to get past validation. A contract for a changed
candidate must carry its own reviewed commit, version and approval reference.

The single existing host must be migrated (the approved signed manual migration
when ordinary update is blocked), booted with the intended pin/path, and checked
not to follow the old preview `/channels/dev`. Preserve its original signed
preview directory and matching rollback material. No quiet access-log interval
is a substitute for that one-host verification. Review actual OCI, migration,
rollback and G1–G8 records for the frozen candidate; this lane's offline tests
are not those records.

## Prepare and sign on the release machine

Existing tools need Node 24, Python 3, Bash and flock. Use the frozen repository;
never read the default release.env. With a supplied public key and a private
key controlled by the operator:

```sh
set -euo pipefail
R="$VERIFY_REPO/tools/release"
V=0.3.0-rc.4.dev.1
"$R/dev-bundle-local.sh" init "$W" "$PUBLIC_PEM" "$KEY_ID"
"$R/dev-bundle-local.sh" stage "$W" "$V" "$PACKER_OUTPUT" < "$OPERATOR_PRIVATE_PEM"
"$R/dev-bundle-local.sh" promote "$W" "$V"
SOURCE=$(readlink -f "$W/download/development")
```

`PACKER_OUTPUT` contains the actual two architectures' payloads and four ZIP
components. No new signing convention is introduced. If provisioning a new key
is explicitly authorized, the following is an **operator-only, never automatic**
procedure; do not enable shell tracing, overwrite an existing key or print PEM:

```sh
set +x
umask 077
test ! -e "$NEW_PRIVATE_PEM"
test ! -e "$NEW_PUBLIC_PEM"
openssl genpkey -algorithm ed25519 -out "$NEW_PRIVATE_PEM"
openssl pkey -in "$NEW_PRIVATE_PEM" -pubout -out "$NEW_PUBLIC_PEM"
node "$VERIFY_REPO/apps/workstation/channel/envelope.mjs" key-id --name devbundle --public-key "$NEW_PUBLIC_PEM"
```

The last command prints only a public fingerprint for independent confirmation.
This lane has neither generated nor read a formal private key.

## Operator provisioning and activation on the VM

The proposed independent root `/srv/polyforge-development` is not presumed to
exist. Node 24 and the frozen verifier repository must be supplied by the
operator; old VM provisioning only provides Python. The old publishing forced
command unsets `PF_CHANNEL_ROOT` and uploads into `/srv/polyforge/incoming`:
**do not use it for this target**. Use the approved operator transport and its
host-key pin to transfer SOURCE and the public contract to a private staging
directory. No SSH identity, host address or secret is inferred by these scripts.

First capture the legacy directory fingerprint on the VM, review it and put
that exact value in the approval JSON. The original path remains untouched and
is rechecked on every action. The target root must not already exist at init:

```sh
set -euo pipefail
R="$VERIFY_REPO/tools/release"
D=/srv/polyforge-development
LEGACY=/srv/polyforge/dl/channels/dev
"$R/dev-target.sh" snapshot "$LEGACY"
node "$R/lib/dev-target-contract.mjs" "$PUBLIC_CONTRACT"
"$R/dev-target.sh" init "$D" "$PUBLIC_CONTRACT" "$LEGACY"
```

`init` copies and fingerprints the complete legacy directory into `D/legacy`,
then points `D/current` to it. The original remains read-only and unmodified.
An authorized operator must own the independent target and be able to read the
legacy source. Do not chmod/chown the old tree to satisfy this tool. Caddy needs
read/traverse of the new root and generations, never the private `state/`.

After the single-host handover is explicitly approved, add this narrowly scoped
route **inside the existing download host**; retain its hardening, logs, TLS,
all other routes and original filesystem root. Back up, `caddy validate`, then
reload only if valid. Initially this serves the preserved old bytes, not dev:

```caddyfile
handle_path /channels/dev/* {
    root * /srv/polyforge-development/current
    @metadata path *.json
    header @metadata Cache-Control "no-cache"
    @blob path /blobs/sha256/*
    header @blob Cache-Control "public, max-age=31536000, immutable"
    file_server
}
```

Do not add authentication or a proxy. This does not change `/channels/rc` or
`/channels/release`. Initial route installation and later old-host rollback are
operator actions, not silently performed by a command.

```sh
"$R/dev-target.sh" publish "$D" "$PUBLIC_CONTRACT" "$UPLOADED_SOURCE"
"$R/dev-target.sh" verify "$D" "$PUBLIC_CONTRACT"
```

`publish` verifies the real distributor output against the approved independent
pin: index plus both architecture pointers, byte-identical versioned manifests,
platform and component hash/size, no extra file types. It copies into a private
generation, re-verifies bytes, records previous pointer and its complete digest,
then atomically renames one symlink under a flock. No visible directory is
mutated. An identical retry is safe; a changed same-version payload is refused.
Later generations must retain older immutable manifests and blobs. No pruning.

After activation, the operator fetches `/channels/dev/index.json`, both Bundle
manifests and every referenced blob through public HTTPS, compares them with
SOURCE and verifies the approved pin; HTTP 200 alone is not acceptance. Also
compare rc/release and original legacy inventories before/after. Any failed
public postcheck requires:

```sh
"$R/dev-target.sh" rollback "$D" "$PUBLIC_CONTRACT"
```

Rollback requires the active version to match, validates the complete previous
view's saved digest, and atomically restores it. On first publication it restores
legacy bytes; later it restores the prior dev generation. Immutable generations
are retained. An error before the link switch leaves the old view intact;
interruption after the switch can be verified or rolled back with the same
contract. The tool validates original legacy bytes and the saved legacy copy
before every operation. Changed legacy bytes, missing rollback data or changed
handover/key binding refuse operation, not silent overwrites. Filesystem rename
is the atomic visibility boundary; actual power-loss/disk and Caddy cache
behavior still need the operator's deployment rehearsal.

The ordinary `dev-release.sh` remains blocked for these candidates: the explicit
`dev-target.sh` is the handover-aware filesystem publication entry, not a network
uploader and not an agent privilege grant. The offline suite uses temporary keys
and the actual distributor output through final mapping, failures and rollback;
it does not claim real host migration or production deployment occurred.
