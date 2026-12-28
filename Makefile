# Only a release tag on HEAD counts, never another one such as green/<date>-<n>.
VERSION ?= $(shell git describe --tags --exact-match --match 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null || echo dev)
GO_LDFLAGS := -X github.com/silgrid/polyforge/internal/version.Version=$(VERSION)

.PHONY: check build vet fmt test xrefs release dev-build aihub-check

build:
	go build -trimpath -ldflags "$(GO_LDFLAGS)" ./...

vet:
	go vet ./...

test:
	# go test hides skip messages without -v: a plain `make test` does not show which tests skipped.
	go test $$(go list ./... | grep -v '/test$$') -count=1
	sh test/e2e-parallel.sh

# Tracked files only: an untracked tree may hold stray .go files.
fmt:
	@out=$$(gofmt -l $$(git ls-files '*.go')); \
	if [ -n "$$out" ]; then \
		echo "gofmt needed on:"; echo "$$out"; exit 1; \
	fi

aihub-check:
	GOWORK=off go build ./cmd/... ./internal/...
	GOWORK=off go vet ./cmd/... ./internal/...
	@out=$$(gofmt -l $$(git ls-files 'cmd/*.go' 'internal/*.go')); \
	if [ -n "$$out" ]; then \
		echo "gofmt needed on:"; echo "$$out"; exit 1; \
	fi
	GOWORK=off go test ./cmd/... ./internal/... -count=1

# Skipped without python3, as it is no build dependency; .polyforge/release.sh never skips it.
xrefs:
	@if command -v python3 >/dev/null 2>&1; then \
		python3 -I docs/design/polyforge-vnext/tools/check-xrefs.py; \
	else \
		echo "xrefs: python3 not found; SKIPPING the design-doc cross-reference check"; \
	fi

check: build vet fmt xrefs test

release:
	@if [ "$(VERSION)" = dev ]; then \
		echo "make release: no git tag on HEAD and no VERSION=<tag> given; refusing to stamp 'dev'"; \
		exit 1; \
	fi
	GOWORK=off CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags "$(GO_LDFLAGS)" -o artifacts/release-$(VERSION)/aihub ./cmd/aihub
	@echo "release: injected internal/version.Version=$(VERSION) (ldflags -X) into artifacts/release-$(VERSION)/aihub (linux-amd64)"

dev-build:
	@if [ -z "$(VERSION)" ] || [ -z "$(COMMIT)" ] || [ -z "$(OUT)" ]; then \
		echo "make dev-build: VERSION=<vX.Y.Z[-pre]> COMMIT=<source commit> OUT=<binary path> are all required"; exit 1; \
	fi
	@if ! printf '%s' "$(VERSION)" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$$'; then \
		echo "make dev-build: VERSION must be a release-shaped vX.Y.Z[-<pre>] string without +build metadata, got '$(VERSION)'"; exit 1; \
	fi
	GOWORK=off go build -trimpath -ldflags "$(GO_LDFLAGS) -X github.com/silgrid/polyforge/internal/version.Commit=$(COMMIT)" -o "$(OUT)" ./cmd/aihub
	@echo "dev-build: stamped internal/version.Version=$(VERSION) and internal/version.Commit=$(COMMIT) into $(OUT) (cmd/aihub)"
