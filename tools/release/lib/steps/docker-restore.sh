#!/usr/bin/env bash
# docker-restore: this run's containers, volumes and networks (names PFX*) removed, then Docker compared with the
# baseline: every baseline container name, volume and network must still exist and none of this run's (PFX*) may be
# left (names other concurrent work added are reported only); every container running at the
# baseline must still run with the same start time (not restarted); buildx builder containers
# (buildx_buildkit_*) are checked only for still existing, not whether they stopped or restarted. This run's test
# images (repository PFX*) and its buildx builder go first; the other images are only reported (W/images-added.txt).
# A rehearsal also removes its host images (host_tag): a release keeps them as the next run's smoke start, a rehearsal's
# are test images nobody starts from.
set -euo pipefail
# shellcheck source=../common.sh
. "$(dirname -- "${BASH_SOURCE[0]}")/../common.sh"
need_context

note "清理：名字以 $PFX 开头的容器、卷、网络，仓库名以 $PFX 开头的镜像（冒烟的测试镜像），本次的 builder $(builder_name)$( [[ $REHEARSAL != 1 ]] || printf '；演练的主机镜像 %s' "$(host_tag '{arm64,amd64}')")"
note "docker_inventory → W/final-*.txt；与 W/baseline-*.txt 比：容器名、卷、网络必须相同；基线时运行的容器 StartedAt 不变（构建器容器 buildx_buildkit_* 只核对是否还在，不核对停止或重启）"
if dry; then exit 0; fi
cleanup_prefix "$PFX"
docker buildx rm "$(builder_name)" > /dev/null 2>&1 || true
while read -r ref; do
  if [[ $ref == "$PFX"* ]]; then docker image rm "$ref" > /dev/null; fi
done < <(docker image ls --format '{{.Repository}}:{{.Tag}}')
docker_inventory "$W/final"
bad=0
# Fatal: anything of the baseline gone, or anything of this run (PFX) left. Names added by other work running at the
# same time (other lanes' tests) are not this run's: reported in W/docker-other-<kind>.txt, not fatal.
for kind in containers volumes networks; do
  comm -23 "$W/baseline-$kind.txt" "$W/final-$kind.txt" > "$W/docker-gone-$kind.txt"
  comm -13 "$W/baseline-$kind.txt" "$W/final-$kind.txt" > "$W/docker-added-$kind.txt"
  grep -F -- "$PFX" "$W/docker-added-$kind.txt" > "$W/docker-left-$kind.txt" || true
  grep -vF -- "$PFX" "$W/docker-added-$kind.txt" > "$W/docker-other-$kind.txt" || true
  if [[ -s $W/docker-gone-$kind.txt || -s $W/docker-left-$kind.txt ]]; then
    say "$kind：基线有、现在没有 $(wc -l < "$W/docker-gone-$kind.txt") 个；本次（$PFX）残留 $(wc -l < "$W/docker-left-$kind.txt") 个："
    cat "$W/docker-gone-$kind.txt" "$W/docker-left-$kind.txt"
    bad=1
  else
    say "$kind：基线的都在，本次没有残留（$(wc -l < "$W/final-$kind.txt")）"
  fi
  if [[ -s $W/docker-other-$kind.txt ]]; then
    say "$kind：别处同时新增 $(wc -l < "$W/docker-other-$kind.txt") 个（非本次前缀，只报告，见 W/docker-other-$kind.txt）："
    cat "$W/docker-other-$kind.txt"
  fi
  rm -f "$W/docker-added-$kind.txt"
done
checked=0
while read -r name id started; do
  [[ $name == /buildx_buildkit_* ]] && continue
  checked=$((checked + 1))
  if ! grep -qxF "$name $id $started" "$W/final-started.txt"; then
    say "运行中的容器 ${name#/} 停了或被重启（基线 StartedAt $started）"
    bad=1
  fi
done < "$W/baseline-started.txt"
(( bad )) || say "基线时运行的 $checked 个容器都没有被重启"
comm -13 "$W/baseline-images.txt" "$W/final-images.txt" > "$W/images-added.txt"
say "新增镜像 $(wc -l < "$W/images-added.txt") 个（W/images-added.txt）"
(( bad == 0 )) || die 'Docker 没有回到基线（基线资源缺失、被重启，或本次前缀有残留）'
