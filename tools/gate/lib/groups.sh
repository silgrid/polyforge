# shellcheck shell=bash
# lib/groups.sh: tools/gate/groups.tsv read, plan, run and merge. Sourced by gate.sh after the release kit's
# common.sh (REPO, say, utc). The format is groups.tsv's own header.
GATE_TABLE=${GATE_TABLE:-$GATE/groups.tsv}

declare -gA GATE_SELECTED=() GATE_REUSE_FROM=() GATE_DONE=() GATE_GROUP_FP=()
declare -ga GATE_JOBS=()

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

# gate_plan_validate [TABLE]: every group and item is named exactly once by the queue and lane rows, as a group or
# as group.item; unknown members, missing entries and duplicates are errors.
gate_plan_validate() {
  local table=${1:-$GATE_TABLE}
  awk -F '\t' '
    function fail(msg) { print "groups.tsv: " msg > "/dev/stderr"; bad = 1 }
    /^[[:space:]]*$/ { next }
    /^[[:space:]]*#/ { next }
    $1 == "group" {
      if (NF != 4) { fail("group row needs 4 fields: " $0); next }
      g = $2
      if (!(g in gseen)) { gseen[g] = 1; gorder[++ng] = g; if (!(g in itemCount)) itemCount[g] = 0 }
      next
    }
    $1 == "item" {
      if (NF != 6) { fail("item row needs 6 fields: " $0); next }
      g = $2; n = $3; key = g "." n
      if (key in itemseen) { fail("duplicate item row " key); next }
      itemseen[key] = 1; igroup[key] = g; iorder[++ni] = key; itemCount[g]++
      next
    }
    $1 == "queue" || $1 == "lane" {
      if (NF != 3) { fail($1 " row needs 3 fields: " $0); next }
      planType[++np] = $1; planName[np] = $2; planMembers[np] = $3
      next
    }
    { fail("unknown row type: " $0) }
    END {
      for (i = 1; i <= np; i++) {
        if (planMembers[i] ~ /^[[:space:]]*$/) { fail(planType[i] " " planName[i] " has no members"); continue }
        n = split(planMembers[i], m, /[[:space:]]+/)
        for (j = 1; j <= n; j++) {
          mem = m[j]
          if (mem == "") continue
          if (mem in gseen) {
            groupPlan[mem]++
            if (groupPlan[mem] > 1) fail("duplicate plan member " mem)
            for (k = 1; k <= ni; k++) if (igroup[iorder[k]] == mem) itemPlan[iorder[k]]++
          } else if (mem in itemseen) {
            itemPlan[mem]++
            groupSplit[igroup[mem]]++
          } else {
            fail("unknown plan member " mem)
          }
        }
      }
      for (i = 1; i <= ni; i++) {
        key = iorder[i]
        if (!(key in itemPlan)) fail("missing from queue/lane plan: " key)
        else if (itemPlan[key] > 1) fail("duplicate plan member " key)
      }
      for (i = 1; i <= ng; i++) {
        g = gorder[i]
        if (itemCount[g] == 0) fail("group " g " has no items")
        else if (!(g in groupPlan) && !(g in groupSplit)) fail("missing from queue/lane plan: group " g)
      }
      exit bad ? 1 : 0
    }
  ' "$table"
}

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
# GROUP.name. The item's lines go to GATE_OUT/results/GROUP.NAME, merged into codes.tsv by gate_merge_results.
gate_run_item() {
  local g=$1 name=$2 kind=$3 iso=$4 cmd=$5 log=$GATE_OUT/$1.$2.log rc=0
  local items='' res=$GATE_OUT/results/$1.$2
  mkdir -p "$GATE_OUT/results"
  : > "$res"
  [[ $kind != items ]] || { items=$GATE_OUT/$g.$name.items.tsv; : > "$items"; }
  (cd "$REPO" && GATE_ITEMS=$items gate_isolate "$iso" sh -c "$cmd") > "$log" 2>&1 || rc=$?
  if [[ $kind == items ]]; then
    awk -F '\t' -v g="$g" 'NF >= 4 { printf "%s.%s\t%s\t%s\t%s%s\n", g, $1, $2, $3, $4, (NF == 5 ? "\t" $5 : "") }' "$items" >> "$res"
    # the command itself failing (nothing written, or a broken run) is an item of its own
    if (( rc != 0 )) || [[ ! -s $items ]]; then printf '%s.%s\t%s\t%s\trun\n' "$g" "$name" "$(( rc == 0 ? 1 : rc ))" "$log" >> "$res"; fi
  else
    printf '%s.%s\t%s\t%s\trun\n' "$g" "$name" "$rc" "$log" >> "$res"
  fi
  say "  $g.$name $rc"
}

# gate_merge_results: append results to GATE_OUT/codes.tsv in the table's item order. A reused group's whole staged
# file goes in once; a selected group's missing or empty item result becomes a failed item.
gate_merge_results() {
  local _t g name kind iso cmd res
  local -A reused=()
  while IFS=$'\t' read -r _t g name kind iso cmd; do
    if [[ -n ${GATE_REUSE_FROM[$g]:-} ]]; then
      if [[ -z ${reused[$g]:-} ]]; then
        res=$GATE_OUT/results/.reuse.$g
        if [[ -f $res ]]; then cat "$res" >> "$GATE_OUT/codes.tsv"; fi
        reused[$g]=1
      fi
      continue
    fi
    res=$GATE_OUT/results/$g.$name
    if [[ -s $res ]]; then
      cat "$res" >> "$GATE_OUT/codes.tsv"
    elif [[ -n ${GATE_SELECTED[$g]:-} ]]; then
      printf '%s.%s\t1\t%s\trun\n' "$g" "$name" "$GATE_OUT/$g.$name.log" >> "$GATE_OUT/codes.tsv"
    fi
  done < <(awk -F '\t' '$1 == "item"' "$GATE_TABLE")
}

# gate_reuse_stage GROUP RECORD: stage GROUP's whole set of item lines of RECORD, in record order, as one file. A flaky
# item stays flaky: under the record's name a later release gate would take it for a pass.
gate_reuse_stage() {
  local g=$1 rec=$2
  mkdir -p "$GATE_OUT/results"
  awk -F '\t' -v g="$1" -v rec="$2" '
    $1 == "item" && index($2, g ".") == 1 {
      print $2 "\t" $3 "\t" $4 "\t" ($5 == "flaky" ? $5 : rec) (NF == 6 ? "\t" $6 : "")
    }' "$rec" > "$GATE_OUT/results/.reuse.$g"
}

gate_group_header() {
  if mkdir "$GATE_OUT/results/.header.$1" 2> /dev/null; then say "$1："; fi
}

# gate_run_member MEMBER: run a plan member (GROUP or GROUP.ITEM) when it is selected and not reused or already run.
gate_run_member() {
  local m=$1 g n _t _g name kind iso cmd
  if [[ $m == *.* ]]; then
    g=${m%%.*}; n=${m#*.}
    if [[ -z ${GATE_SELECTED[$g]:-} || -n ${GATE_DONE[$g]:-} || -n ${GATE_REUSE_FROM[$g]:-} ]]; then return 0; fi
    gate_group_header "$g"
    while IFS=$'\t' read -r _t _g name kind iso cmd; do
      gate_run_item "$g" "$name" "$kind" "$iso" "$cmd"
    done < <(awk -F '\t' -v g="$g" -v n="$n" '$1 == "item" && $2 == g && $3 == n' "$GATE_TABLE")
  else
    g=$m
    if [[ -z ${GATE_SELECTED[$g]:-} || -n ${GATE_DONE[$g]:-} || -n ${GATE_REUSE_FROM[$g]:-} ]]; then return 0; fi
    gate_run_group "$g"
  fi
}

gate_run_queue() {
  local _t kind name members m
  while IFS=$'\t' read -r _t kind members; do
    [[ $_t == queue ]] || continue
    for m in $members; do gate_run_member "$m"; done
  done < <(awk -F '\t' '$1 == "queue"' "$GATE_TABLE")
}

gate_run_lane() {
  local members=$1 m
  for m in $members; do gate_run_member "$m"; done
}

# gate_run_job CMD...: run a bash function in the background and wait, tracking its pid for gate_stop.
gate_run_job() {
  GATE_JOBS=()
  "$@" &
  local pid=$!
  GATE_JOBS=("$pid")
  wait "$pid" || true
  GATE_JOBS=()
}

# gate_run_plan: the queue rows first, in table and member order, serially; then every lane as its own background
# bash function (not an external command, whose children would inherit ignored SIGINT), members serially in order.
gate_run_plan() {
  local _t name members pid
  gate_run_job gate_run_queue
  while IFS=$'\t' read -r _t name members; do
    [[ $_t == lane ]] || continue
    gate_run_lane "$members" &
    GATE_JOBS+=("$!")
  done < <(awk -F '\t' '$1 == "lane"' "$GATE_TABLE")
  for pid in "${GATE_JOBS[@]:-}"; do
    [[ -n $pid ]] || continue
    wait "$pid" || true
  done
  GATE_JOBS=()
}

# gate_tree PID: PID and every process under it.
gate_tree() {
  local child
  for child in $(pgrep -P "$1" 2> /dev/null); do gate_tree "$child"; done
  echo "$1"
}

# gate_stop RC: end every job's process tree (TERM, then KILL) without signalling this process's own group.
gate_stop() {
  local rc=${1:-1} pid pids=()
  trap '' INT TERM
  for pid in "${GATE_JOBS[@]:-}"; do
    [[ -n $pid ]] || continue
    mapfile -t -O "${#pids[@]}" pids < <(gate_tree "$pid")
  done
  if (( ${#pids[@]} )); then
    kill -TERM "${pids[@]}" 2> /dev/null || true
    sleep 1
    kill -KILL "${pids[@]}" 2> /dev/null || true
  fi
  wait 2> /dev/null || true
  exit "$rc"
}

# gate_group_lines_write: the selected groups' record lines, one per non-prep group in table order.
gate_group_lines_write() {
  local g
  for g in $(gate_groups); do
    [[ $g == prep ]] && continue
    [[ -n ${GATE_SELECTED[$g]:-} ]] || continue
    if [[ -n ${GATE_REUSE_FROM[$g]:-} ]]; then
      printf '%s\t%s\t%s\n' "$g" "${GATE_GROUP_FP[$g]}" "${GATE_REUSE_FROM[$g]}"
    else
      printf '%s\t%s\trun\n' "$g" "${GATE_GROUP_FP[$g]}"
    fi
  done
}

# gate_run_group GROUP: every item of GROUP, in the table's order.
gate_run_group() {
  local g=$1 _t _g name kind iso cmd
  gate_group_header "$g"
  while IFS=$'\t' read -r _t _g name kind iso cmd; do
    gate_run_item "$g" "$name" "$kind" "$iso" "$cmd"
  done < <(awk -F '\t' -v g="$1" '$1 == "item" && $2 == g' "$GATE_TABLE")
}
