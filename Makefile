# Stamped into the AIHub binary at link time (internal/version.Version). Only a release tag on HEAD counts, never another one such
# as green/<date>-<n>. The release tags AFTER the build, so it passes VERSION=<tag> itself.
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

# Tracked files only: an untracked tree may hold stray .go files. .polyforge/verify-scope.conf runs the same gate.
fmt:
	@out=$$(gofmt -l $$(git ls-files '*.go')); \
	if [ -n "$$out" ]; then \
		echo "gofmt needed on:"; echo "$$out"; exit 1; \
	fi

# Only cmd/ and internal/: the ./test acceptance harness is the full bar's.
aihub-check:
	GOWORK=off go build ./cmd/... ./internal/...
	GOWORK=off go vet ./cmd/... ./internal/...
	@out=$$(gofmt -l $$(git ls-files 'cmd/*.go' 'internal/*.go')); \
	if [ -n "$$out" ]; then \
		echo "gofmt needed on:"; echo "$$out"; exit 1; \
	fi
	GOWORK=off go test ./cmd/... ./internal/... -count=1

# Without python3 the check is skipped, as it is no build dependency; .polyforge/release.sh runs it and never skips it.
xrefs:
	@if command -v python3 >/dev/null 2>&1; then \
		python3 -I docs/design/polyforge-vnext/tools/check-xrefs.py; \
	else \
		echo "xrefs: python3 not found; SKIPPING the design-doc cross-reference check"; \
	fi

check: build vet fmt xrefs test

# The shared AIHub's binary for linux-amd64, which .polyforge/release.sh builds the image from.
release:
	@if [ "$(VERSION)" = dev ]; then \
		echo "make release: no git tag on HEAD and no VERSION=<tag> given; refusing to stamp 'dev'"; \
		exit 1; \
	fi
	GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$(GO_LDFLAGS)" -o artifacts/release-$(VERSION)/aihub ./cmd/aihub
	@echo "release: injected internal/version.Version=$(VERSION) (ldflags -X) into artifacts/release-$(VERSION)/aihub (linux-amd64)"

# The AIHub a host Bundle ships, built by tools/release/lib/steps/pf.sh with GOOS, GOARCH and CGO_ENABLED=0 in its environment.
# Nothing is read from git. +build metadata is refused too: the version is compared as SemVer.
dev-build:
	@if [ -z "$(VERSION)" ] || [ -z "$(COMMIT)" ] || [ -z "$(OUT)" ]; then \
		echo "make dev-build: VERSION=<vX.Y.Z[-pre]> COMMIT=<source commit> OUT=<binary path> are all required"; exit 1; \
	fi
	@if ! printf '%s' "$(VERSION)" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$$'; then \
		echo "make dev-build: VERSION must be a release-shaped vX.Y.Z[-<pre>] string without +build metadata, got '$(VERSION)'"; exit 1; \
	fi
	GOWORK=off go build -trimpath -ldflags "$(GO_LDFLAGS) -X github.com/silgrid/polyforge/internal/version.Commit=$(COMMIT)" -o "$(OUT)" ./cmd/aihub
	@echo "dev-build: stamped internal/version.Version=$(VERSION) and internal/version.Commit=$(COMMIT) into $(OUT) (cmd/aihub)"
