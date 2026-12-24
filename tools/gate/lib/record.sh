# shellcheck shell=bash
# lib/record.sh: the gate record and its signed result. One record per commit, GATE_RECORDS/<commit>.txt, the release
# kit's format (its verify step reads the G8 checks of it, lib/verify-items.sh verify_plan), written whole:
#   commit, the toolchain and environment lines (lib/toolchain-fingerprint.sh), recorded <UTC>, work <dir>,
#   release yes|no (the release-only groups ran),
#   group <G> <fingerprint> <run | the record it was reused from>, one per group,
#   item <G.name> <rc> <log> <run | flaky | the record it was reused from> [package fingerprint], one per item;
#     flaky: red in the run, green in every rerun of its red tests (lib/rerun.sh), and so wherever it is reused.

# gate_record_write RECORD FINGERPRINT CODES GROUPS WORK RELEASE(0|1)
gate_record_write() {
  local rec=$1 tmp
  mkdir -p "$(dirname -- "$rec")" || return 1
  tmp=$(dirname -- "$rec")/.$(basename -- "$rec").tmp
  { cat "$2"
    printf 'recorded\t%s\nwork\t%s\nrelease\t%s\n' "$(utc)" "$5" "$( (( $6 )) && echo yes || echo no)"
    awk -F '\t' '{ printf "group\t%s\t%s\t%s\n", $1, $2, $3 }' "$4"
    awk -F '\t' '{ printf "item\t%s\t%s\t%s\t%s%s\n", $1, $2, $3, ($4 == "" ? "run" : $4), (NF == 5 ? "\t" $5 : "") }' "$3"; } > "$tmp" && mv -f "$tmp" "$rec"
}

# gate_reuse_find GROUP FINGERPRINT RELEASE(0|1): the newest record (GATE_RECORDS) that ran or reused GROUP under
# FINGERPRINT with every one of its items 0, and for a release none of them flaky; nothing (and 1) when none.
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

# gate_reuse_apply GROUP RECORD: GROUP's items of RECORD into GATE_OUT/codes.tsv, from = RECORD.
gate_reuse_apply() {
  awk -F '\t' -v g="$1" -v rec="$2" '$1 == "item" && index($2, g ".") == 1 { printf "%s\t%s\t%s\t%s%s\n", $2, $3, $4, rec, (NF == 6 ? "\t" $6 : "") }' "$2" \
    >> "$GATE_OUT/codes.tsv"
}

# gate_sign RECORD RESULT: RESULT, the signed result of RECORD (tools/gate/result.mjs sign) with the release signing
# key KEY on stdin only: never argv, the environment, a copy or a log; xtrace refused.
gate_sign() {
  local tmp=$2.tmp
  [[ $- != *x* ]] || { echo 'xtrace 开着，拒绝签名' >&2; return 1; }
  node "$GATE/result.mjs" sign "$1" "$tmp" < "$KEY" && mv -f "$tmp" "$2"
}
