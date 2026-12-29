# shellcheck shell=bash

# Prints the spec files test-browser owes since VERIFY_LAST, the record verify_plan settled on; exit 1: it owes them all.
browser_specs() {
  local commit=$1 a f rc log from
  [[ -n ${VERIFY_LAST:-} ]] || return 1
  a=$(sed -n 's/^commit\t//p' "$VERIFY_LAST")
  IFS=$'\t' read -r _ _ rc log from < <(grep -P '^item\tG8\.test-browser\t' "$VERIFY_LAST") || return 1
  [[ $from != flaky || ${GATE_RELEASE:-0} == 0 ]] || return 1
  while IFS= read -r f; do
    [[ " $(verify_hits "$f") " == *' test-browser '* ]] || continue
    # Playwright reads a file argument as a regular expression.
    [[ $f =~ ^apps/desktop/test/[A-Za-z0-9_./-]+\.spec\.ts$ && -f $f ]] || return 1
    printf '%s\n' "${f#apps/desktop/}"
  done < <(git diff --no-renames --name-only "$a" "$commit")
  [[ $rc == 0 && $from != flaky ]] || node tools/gate/lib/browser-reds.mjs "$log"
}

browser_from() {
  awk -F '\t' -v rec="$VERIFY_LAST" '$1 == "item" && $2 == "G8.test-browser" { print ($5 == "flaky" ? $5 : rec) }' "$VERIFY_LAST"
}
