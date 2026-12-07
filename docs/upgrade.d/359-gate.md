
## v0.3.0, version tickets, the release gate and the maintainer's confirmation (polyforge#359, rc.2)

A release is now its milestone's version ticket, and only a maintainer's
confirmation binds the release lane. AIHub refuses a work item filed on
the release lane (`CORE-409 RELEASE_NEEDS_CONFIRM`) and binds it only by
one PATCH carrying the move `needs_owner` → `ready`, from a project
maintainer or an admin; a bound one never goes back to `draft` or
`needs_owner` (`RELEASE_BOUND`). `pf file create --bundle release` no
longer files a release: use `pf file release new`, then `pf file release
confirm <id>` once the gate holds. A maintainer waives a known red for a
release with `pf file release waive <fix-id> --reason R --until T`; no other
write sets `known_red.waived` (`CORE-400 KNOWN_RED_WAIVER_RESERVED`).

Two built-in schedules run on every host: `release-ticket` files the
version ticket of every milestone an open work item names (only in a
project whose repository carries `.polyforge/release.sh` in its local
clone) and `release-gate` judges the version tickets in preparation every
ten minutes, writes `## 发版门禁` into them, raises the work items holding a
release back to `high` once, and moves a ticket whose items 1–5 hold to
`needs_owner`. Switch either off on a host with `pf ops schedules disable
<name>`. Past a version's cutoff (`## 版本计划`, `pf file release plan`),
`pf file create`/`edit --milestone M` and the host page's create file the
work item into the next milestone; `--after-cutoff` keeps M.

After the upgrade the hosts file a version ticket for each milestone that
has open work items and none yet: cancel the ones you do not release this
way. Rolling back to rc.1: a version ticket not yet confirmed is an
unbound work item there and nothing runs it; a confirmed one (bound,
ready) is one rc.1 would claim and release by its own rules — finish or
cancel confirmed version tickets before rolling back. The waiver and the
version-ticket attrs (`release`, `release_gate`, `known_red.waived`) are
attrs rc.1 ignores; no table or column changed.
