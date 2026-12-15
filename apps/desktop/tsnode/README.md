# tsnode — the desktop client's embedded Tailscale node

A small Go program that embeds a Tailscale node (tsnet, userspace) for the
desktop client. It reuses the Android bridge's core (`apps/android/tsbridge`,
imported directly, no shared package) and implements its `Host` interface with
plain files: node state under `<dir>/state` (0700/0600), logs on stderr.

It talks to the Electron main process over stdin/stdout, one JSON object per
line: `start`, `login`, `logout`, `close`, `targets`, `node` and `probe`
requests (each answered once with the same `type`), `state` and `proxy` events
(no answer). The proxy it reports listens on 127.0.0.1 only, with a per-run
random Basic credential, and forwards only to the `targets` allowlist.

## Build

Built like the Android bridge, without logtail uploads (wiring the binary into
the mac and linux-client release builds is the release kit's work):

```
cd apps/desktop/tsnode && GOWORK=off go build -tags ts_omit_logtail -trimpath
GOWORK=off go test -tags ts_omit_logtail -count=1 ./...
```

The `tailscale.com` version follows `apps/android/tsbridge`'s go.mod (the module
is pulled in with a `replace`). Tests run against Tailscale's in-process
control server (testcontrol) and a local DERP/STUN server — no real tailnet.
