# Development Bundle target paths — blocked on legacy migration

**The final URL namespace is plural `channels`. It is not deployed or usable
for true dev yet.** The singular `channel` proposal is withdrawn. The earlier
`/channels/development` proposal is also superseded, not an alternative approved
production route. Do not run provisioning or activation from either draft.

## Final target mapping versus signed identity

| Intended public URL prefix | Signed `payload.channel` | Status |
|---|---|---|
| `/channels/dev` | `dev` | Blocked: the exact URL is the existing rc.3 preview entry |
| `/channels/rc` | `rc` | Preview target; migration and deployment not performed |
| `/channels/release` | `stable` | Stable target; URL `release` does not rename the signed ID |

The existing `/channels/dev` serves rc.3 preview envelopes whose signed channel
is `dev`. Preserve their raw signed bytes, versioned manifests and original
pointers. Do not point them at a new development Bundle, redirect them to a new
dev root, rewrite their payload to `rc`, or re-sign an old release to make a
mapping appear complete. A URL mapping is not permission to relax verification.

## Existing evidence and unchanged trust

The existing distribution is Alibaba Cloud Hong Kong lightweight VM + Caddy,
not an established OSS bucket: `vm/PROVISION.md` identifies the machine and
DNS-only download name; `vm/files/dl-block.caddy` serves `/srv/polyforge/dl`;
`lib/steps/publish-vm.sh` uses rsync and the SSH forced command. The archived rc.3
runbook records reuse of the existing VM kit. These are source/archive evidence,
not a fresh inspection of the server.

DIST keeps `keyName=devbundle`, with the exact key ID
`devbundle-<first 16 lowercase hex of SHA-256(SPKI DER)>`. Its key must differ
from the old public key. The formal development public key has not been supplied.
There is no new signing alias and no loosened signature check. DEVCH owns host
URL/pin acceptance; this update changes no consumer file or production helper.

The previously suggested `/srv/polyforge-development` remains **unapproved**:
no directory, permissions, account, Caddy route or verifier runtime is assumed
to exist. The internal local generation path `dl/channels/dev` and the local
`download/development` view are filesystem details, not evidence that the
public `/channels/dev` can safely be reused.

## Production contract remains closed

`lib/dev-target-contract.mjs` retains its existing rejection of `/channels/dev`.
A public approval JSON naming the final desired dev root must still fail, even
with a valid independent test key and an approval reference. The checker still
recognizes the previous draft's shape only as `contract-valid-not-authorized`;
that output is not approval to deploy the superseded `/channels/development`
route. Do not use it as a release authorization or bypass. Missing/incorrect
pins, old public keys, private PEMs and extra fields remain rejected.

The singular forms `/channel/dev`, `/channel/rc`, `/channel/release` are also
rejected. The final dev prefix must not be enabled by deleting the legacy-root
guard or making consumers unconditionally accept any `dev` root.

## Migration prerequisites before opening the final dev root

1. Approve and verify a preview migration to `/channels/rc`. Inventory the old
   signed manifests and pointer bytes and retain rollback material. A copy of an
   old `channel: dev` signature is not a new `channel: rc` signature: define and
   test the migration trust/selection path explicitly, without editing signed
   bytes or weakening channel checks.
2. Confirm that old hosts no longer use the old `/channels/dev` preview entry,
   with an agreed inventory and evidence criterion. Lack of a request in a brief
   log window alone is not proof. Block publishing true dev while any unresolved
   old host can still follow that URL. Migration and rollback must be tested on
   real artifacts, not inferred from isolated fixtures.
3. Obtain explicit authorization for the namespace handover and independent
   deployment root, supply the actual development public PEM and verified pin,
   and specify how preserved old pointers/signatures remain available for
   rollback. **Do not replace the current pointer before that handover.**
4. Only then revise the contract and consumer target validation together, consume
   the actual distributor output in S0/S1 integration, and run the frozen
   candidate's real OCI, migration and complete G1–G8 release checks. None of
   those production requirements is asserted complete here.

## Offline checks for this blocked state

`test/dev-target-contract.test.mjs` checks that the colliding final dev URL and
all withdrawn singular URLs remain rejected, with no wiring JSON emitted. It
also checks the intended URL/signature distinction (`release` maps to `stable`),
and retains a synthetic rc.3 signed envelope and pointer byte-for-byte while
checking refusals. These are contract tests, not migration completion evidence.

Existing local Bundle delivery remains usable only for isolated rehearsal. No
network, SSH, cloud reads/writes, real configuration or credentials are required.
The eventual route is public direct download from Alibaba infrastructure, without
an AIHub proxy, download authentication or short-lived authorization layer.
