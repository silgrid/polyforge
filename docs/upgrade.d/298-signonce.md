
## v0.3.0, a host restarted within a second is no longer refused by its AIHub (polyforge#298, rc.2)

A host signs every request it sends its AIHub with the machine key. The
signature covered the request and its second only, so two identical
requests in one second carried the same signature and the AIHub refused
the second one as a replay (`AUTH-401 machine signature replayed`). A
host restarted within a second of its last heartbeat was refused and
waited two minutes before it reconnected; a scheduled job re-run right
after a crash could be refused the same way.

Every signed request now carries a fresh random nonce in a new
`X-PF-Nonce` header, and the signature covers it. The AIHub remembers
nonces instead of signatures: two identical requests in one second both
pass, the same nonce sent again is still refused.

Upgrade the AIHub first, then the hosts, as every release does. The new
AIHub still accepts the old signature (no `X-PF-Nonce`) from a host not
upgraded yet and treats it as before, so the hosts keep working while
they wait. Nothing stored changes.

Rolling back to rc.1: roll the hosts back first, then the AIHub. An rc.1
AIHub does not know the nonce and refuses every request an rc.2 host
signs (`AUTH-401 machine signature is missing, invalid, or out of the
±300 s window`); the host shows its AIHub as unreachable until one of
the two matches the other again.
