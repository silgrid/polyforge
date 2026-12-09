# shellcheck shell=bash
# Shared by local identification and the legacy release, before either needs release settings.

# shellcheck disable=SC2034 # Used by the sourcing entry points.
LINE=0.3.0
# shellcheck disable=SC2034 # Shared by the legacy kit and the local development distributor.
PUBLIC_DEV_KEY_ID=dev-1a312310322d2bf5

die() { printf '错误：%s\n' "$*" >&2; exit 1; }

release_head() {
  GIT_NO_LAZY_FETCH=1 git -C "$REPO" rev-parse --verify --quiet 'HEAD^{commit}' || { echo "$REPO 不是 git checkout（或还没有提交）" >&2; return 1; }
}

verify_release_commit() {   # COMMIT HEAD: print the resolved commit only when it is HEAD
  local want
  want=$(GIT_NO_LAZY_FETCH=1 git -C "$REPO" rev-parse --verify --quiet --end-of-options "$1^{commit}") || die "--commit：本 checkout 里没有提交 $1"
  [[ $want == "$2" ]] || die "--commit $1 是 $want，但 HEAD 是 $2：把发布 worktree 移到它上面（README：发布 worktree）"
  printf '%s\n' "$want"
}

# Reserve the new suffix in the old path even when the product parser is unavailable or rejects the spelling.
has_development_suffix() { [[ $1 == *.dev.* ]]; }
block_legacy_development() {
  if has_development_suffix "$1"; then die "开发候选 $1 尚未接通分发，不得进入旧发布流程"; fi
}

development_anchor() {
  node --input-type=module - "$REPO/packages/shared/src/release-order.mjs" "$1" <<'JS'
import { pathToFileURL } from 'node:url';
const { parseReleasePayloadVersion } = await import(pathToFileURL(process.argv[2]));
const parsed = parseReleasePayloadVersion(process.argv[3]);
if (parsed?.kind !== 'development') process.exit(1);
console.log(parsed.anchor);
JS
}
