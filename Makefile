# Version stamped into the AIHub binary (cmd/aihub) at link time:
# internal/version.Version, printed by `aihub --version` (on a host `pf aihub
# --version` hands the flag to it). Defaults to the release tag
# (vX.Y.Z) when HEAD is exactly tagged with one, else "dev" - never another
# tag on HEAD, such as a green/<date>-<n> releasable marker (tools/green-tag).
# The documented release procedure tags AFTER the build, so it passes
# VERSION=<tag> explicitly to `make release`.
VERSION ?= $(shell git describe --tags --exact-match --match 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null || echo dev)
GO_LDFLAGS := -X github.com/silgrid/polyforge/internal/version.Version=$(VERSION)

.PHONY: check build vet fmt test xrefs release dev-build aihub-check

build:
	go build -trimpath -ldflags "$(GO_LDFLAGS)" ./...

vet:
	go vet ./...

test:
	# go test suppresses skip messages unless -v (or -json) is on, so a plain
	# `make test` does NOT show which tests skipped; run `go test -v ./...` when
	# that evidence matters.
	# The ./test acceptance package runs through test/e2e-parallel.sh: one
	# process per test, E2E_JOBS at a time, against the TS pf and the TS
	# station of this tree (it needs the root `npm ci`) and cmd/aihub.
	# `go test ./test/ -timeout 20m` still runs it serially; it takes longer
	# than go's default 10m per-package timeout.
	go test $$(go list ./... | grep -v '/test$$') -count=1
	sh test/e2e-parallel.sh

# fmt lists tracked .go files only: an untracked tree (an older checkout's
# pi-web/node_modules) may carry stray .go files, which a `gofmt -l .` walk
# would read. .polyforge/verify-scope.conf runs the same gate.
fmt:
	@out=$$(gofmt -l $$(git ls-files '*.go')); \
	if [ -n "$$out" ]; then \
		echo "gofmt needed on:"; echo "$$out"; exit 1; \
	fi

# The Go part of `npm run check` is limited to
# cmd/ and internal/ — AIHub's Go (cmd/aihub, internal/aihub and the
# internal/common packages it links) and the repository contract tests
# (internal/contracttest); the ./test acceptance harness is the full bar's.
aihub-check:
	GOWORK=off go build ./cmd/... ./internal/...
	GOWORK=off go vet ./cmd/... ./internal/...
	@out=$$(gofmt -l $$(git ls-files 'cmd/*.go' 'internal/*.go')); \
	if [ -n "$$out" ]; then \
		echo "gofmt needed on:"; echo "$$out"; exit 1; \
	fi
	GOWORK=off go test ./cmd/... ./internal/... -count=1

# xrefs checks the design doc set's cross-references and section anchors
# (docs/design/polyforge-vnext/tools/check-xrefs.py; archived docs are not
# checked). python3 is not a build dependency: without it the step is
# skipped with a message instead of failing the whole check.
# .polyforge/release.sh runs the same checker before its test gate, but with
# python3 required (a release fails instead of skipping); RELEASE_XREFS_CMD
# overrides it the way RELEASE_TEST_CMD overrides the test gate.
xrefs:
	@if command -v python3 >/dev/null 2>&1; then \
		python3 -I docs/design/polyforge-vnext/tools/check-xrefs.py; \
	else \
		echo "xrefs: python3 not found; SKIPPING the design-doc cross-reference check"; \
	fi

# check runs the Go gates.
check: build vet fmt xrefs test

# release builds the shared AIHub server's binary — cmd/aihub, linux-amd64,
# the one file deploy/Dockerfile copies into the image — with the git tag
# injected into internal/version.Version via -ldflags -X, into
# artifacts/release-<tag>/aihub (.polyforge/release.sh builds the image from
# it). Pass VERSION=<tag> (the release procedure builds before tagging) or
# run it on the tagged commit itself. Refuses to stamp the un-injected "dev".
release:
	@if [ "$(VERSION)" = dev ]; then \
		echo "make release: no git tag on HEAD and no VERSION=<tag> given; refusing to stamp 'dev'"; \
		exit 1; \
	fi
	GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$(GO_LDFLAGS)" -o artifacts/release-$(VERSION)/aihub ./cmd/aihub
	@echo "release: injected internal/version.Version=$(VERSION) (ldflags -X) into artifacts/release-$(VERSION)/aihub (linux-amd64)"

# dev-build: the AIHub a host Bundle ships (station/aihub/aihub, the one
# `pf aihub` hands its arguments to), built by the release kit's pf step
# (tools/release/lib/steps/pf.sh) once per architecture with GOOS/GOARCH and
# CGO_ENABLED=0 from its environment. Everything is explicit and never read
# from git: VERSION is the Bundle's version and COMMIT the source commit it
# is cut from; an empty or non-release-shaped VERSION refuses (+build
# metadata included: the version is compared as SemVer). Like make release
# it stamps internal/version at link time.
dev-build:
	@if [ -z "$(VERSION)" ] || [ -z "$(COMMIT)" ] || [ -z "$(OUT)" ]; then \
		echo "make dev-build: VERSION=<vX.Y.Z[-pre]> COMMIT=<source commit> OUT=<binary path> are all required"; exit 1; \
	fi
	@if ! printf '%s' "$(VERSION)" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$$'; then \
		echo "make dev-build: VERSION must be a release-shaped vX.Y.Z[-<pre>] string without +build metadata, got '$(VERSION)'"; exit 1; \
	fi
	GOWORK=off go build -trimpath -ldflags "$(GO_LDFLAGS) -X github.com/silgrid/polyforge/internal/version.Commit=$(COMMIT)" -o "$(OUT)" ./cmd/aihub
	@echo "dev-build: stamped internal/version.Version=$(VERSION) and internal/version.Commit=$(COMMIT) into $(OUT) (cmd/aihub)"
