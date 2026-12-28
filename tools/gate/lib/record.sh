# shellcheck shell=bash
# The gate record, one per commit, in the release kit's format: its verify step reads the G8 checks (verify_plan). Tab-separated:
#   commit, the toolchain and environment lines (lib/toolchain-fingerprint.sh), recorded <UTC>, work <dir>, release yes|no,
#   group <G> <fingerprint> <run | the record it was reused from>
#   item <G.name> <rc> <log> <run | flaky | the record it was reused from> [package fingerprint]
# flaky: red in the run, green in every rerun of its red tests, and it stays so wherever it is reused.

gate_record_write() {
  local rec=$1 tmp
  mkdir -p "$(dirname -- "$rec")" || return 1
  tmp=$(dirname -- "$rec")/.$(basename -- "$rec").tmp
  { cat "$2"
    printf 'recorded\t%s\nwork\t%s\nrelease\t%s\n' "$(utc)" "$5" "$( (( $6 )) && echo yes || echo no)"
    awk -F '\t' '{ printf "group\t%s\t%s\t%s\n", $1, $2, $3 }' "$4"
    awk -F '\t' '{ printf "item\t%s\t%s\t%s\t%s%s\n", $1, $2, $3, ($4 == "" ? "run" : $4), (NF == 5 ? "\t" $5 : "") }' "$3"; } > "$tmp" && mv -f "$tmp" "$rec"
}

# The newest record with GROUP under FINGERPRINT, every item 0 and for a release none flaky; 1 when there is none.
gate_reuse_find() {
  local g=$1 fp=$2 release=$3 rec
  while IFS=$'\t' read -r _ rec; do
    awk -F '\t' -v g="$g" -v fp="$fp" -v release="$release" '
      $1 == "group" && $2 == g && $3 == fp { seen = 1 }
      $1 == "item" && index($2, g ".") == 1 { n++; if ($3 != "0" || (release && $5 == "flaky")) bad = 1 }
      END { exit !(seen && n > 0 && !bad) }' "$rec" && { printf '%s\n' "$rec"; return 0; }
  done < <(for rec in "$GATE_RECORDS"/*.txt; do
             [[ -f $rec ]] && printf '%s\t%s\n' "$(sed -n 's/^recorded\t//p' "$rec")" "$rec"
           done | LC_ALL=C sort -r)
  return 1
}

# The signing key KEY goes on stdin only: never argv, the environment, a copy or a log.
gate_sign() {
  local tmp=$2.tmp
  [[ $- != *x* ]] || { echo 'xtrace 开着，拒绝签名' >&2; return 1; }
  node "$GATE/result.mjs" sign "$1" "$tmp" < "$KEY" && mv -f "$tmp" "$2"
}
