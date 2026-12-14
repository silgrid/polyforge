# shellcheck shell=bash
# lib/groups.sh: tools/gate/groups.tsv read and run. Sourced by gate.sh after the release kit's common.sh (REPO, say,
# utc). The format is groups.tsv's own header.
GATE_TABLE=${GATE_TABLE:-$GATE/groups.tsv}

# gate_groups: the group names, in the table's order.
gate_groups() { awk -F '\t' '$1 == "group" { print $2 }' "$GATE_TABLE"; }
# gate_group_field GROUP reuse|when: the group row's field.
gate_group_field() {
  awk -F '\t' -v g="$1" -v f="$2" '$1 == "group" && $2 == g { print (f == "reuse" ? $3 : $4) }' "$GATE_TABLE"
}
# gate_due GROUP RELEASE BASE: whether GROUP enters a gate round by itself (gate.sh --groups selects regardless):
# always, or a release group with --release. A manual group (SC) never does.
gate_due() {
  local when
  when=$(gate_group_field "$1" when)
  [[ $when == always || ($2 == 1 && $when == release) ]]
}

# gate_group_rows GROUP: the group's own rows (its definition, part of its fingerprint).
gate_group_rows() { awk -F '\t' -v g="$1" '($1 == "group" || $1 == "item") && $2 == g' "$GATE_TABLE"; }

# gate_group_fingerprint GROUP TOOLS: sha256 of the group's rows, the tracked tree but the paths its reuse policy
# leaves out (tree-except:<ERE>), and the toolchain and environment lines TOOLS.
gate_group_fingerprint() {
  local g=$1 policy skip='^$'
  policy=$(gate_group_field "$g" reuse)
  [[ $policy == tree-except:* ]] && skip=${policy#tree-except:}
  { gate_group_rows "$g"
    git -C "$REPO" ls-tree -r HEAD | awk -F '\t' -v s="$skip" '$2 !~ s'
    printf '%s\n' "$2"; } | sha256sum | cut -d ' ' -f1
}

# gate_isolate ISOLATION CMD...: CMD with the release signing key unreadable (a private mount namespace binds
# /dev/null over it: a test never reads the key, the signature is gate.sh's last step); netns also leaves only lo.
gate_isolate() {
  local iso=$1
  shift
  local -a ns=(unshare -m)
  [[ $iso == netns ]] && ns=(unshare -m -n)
  # shellcheck disable=SC2016  # the inner sh expands them
  "${ns[@]}" sh -c 'mount --bind /dev/null "$1" || exit 125; [ "$2" = netns ] && { ip link set lo up || exit 125; }; shift 2; exec "$@"' \
    gate "$KEY" "$iso" "$@"
}

# gate_run_item GROUP NAME KIND ISOLATION COMMAND: one item from the repository root, its output in GATE_OUT/G.N.log
# (never a pipe). An items row's command writes its own lines "name rc log from" into $GATE_ITEMS; each becomes
# GROUP.name. Appends "GROUP.NAME rc log from" lines to GATE_OUT/codes.tsv.
gate_run_item() {
  local g=$1 name=$2 kind=$3 iso=$4 cmd=$5 log=$GATE_OUT/$1.$2.log rc=0
  local items=''
  [[ $kind != items ]] || { items=$GATE_OUT/$g.$name.items.tsv; : > "$items"; }
  (cd "$REPO" && GATE_ITEMS=$items gate_isolate "$iso" sh -c "$cmd") > "$log" 2>&1 || rc=$?
  if [[ $kind == items ]]; then
    awk -F '\t' -v g="$g" 'NF >= 4 { printf "%s.%s\t%s\t%s\t%s%s\n", g, $1, $2, $3, $4, (NF == 5 ? "\t" $5 : "") }' "$items" >> "$GATE_OUT/codes.tsv"
    # the command itself failing (nothing written, or a broken run) is an item of its own
    if (( rc != 0 )) || [[ ! -s $items ]]; then printf '%s.%s\t%s\t%s\trun\n' "$g" "$name" "$(( rc == 0 ? 1 : rc ))" "$log" >> "$GATE_OUT/codes.tsv"; fi
  else
    printf '%s.%s\t%s\t%s\trun\n' "$g" "$name" "$rc" "$log" >> "$GATE_OUT/codes.tsv"
  fi
  say "  $g.$name $rc"
}

# gate_run_group GROUP: every item of GROUP, in the table's order.
gate_run_group() {
  local g=$1 _t _g name kind iso cmd
  say "$g："
  while IFS=$'\t' read -r _t _g name kind iso cmd; do
    gate_run_item "$g" "$name" "$kind" "$iso" "$cmd"
  done < <(awk -F '\t' -v g="$1" '$1 == "item" && $2 == g' "$GATE_TABLE")
}
