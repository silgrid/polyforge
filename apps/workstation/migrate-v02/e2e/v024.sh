#!/bin/sh
# The migration e2e's in-container half (run.sh copies this file, fakepi, the lane and the kit to /opt/mige/ of a
# v0.2.4 workstation container and runs it with docker exec). Every subcommand prints `mige: …` progress on stderr
# and, where the e2e needs values, one `key=value` line per value on stdout. Never prints a credential.
#   prepare           model stand-in config (Pi models.json, Claude settings env), pi/claude on PATH, the fake harness
#                     (claude_bin → /opt/mige/fakeclaude), the e2e lane as a user lane of /workspace
#   seed              workspace files, a repo with an unpushed branch, scratch, credential decoys, CLI sessions,
#                     memories, a wrapped and a registration ticket, and a ticket paused at its second step
#   install-kit F SHA what the export skill's install does after the upload: check the sha256, unpack into both skill dirs
#   export CATS SCR   the export skill's script path: probe, stop the daemon's auto-pull, build (stdout: package=…)
# MIGE_MODE=local|external picks the project (workstation | team).
set -eu
say() { printf 'mige: %s\n' "$*" >&2; }
die() { printf 'mige: FAIL: %s\n' "$*" >&2; exit 1; }
mode=${MIGE_MODE:-local}
case $mode in local) project=workstation ;; external) project=team ;; *) die "MIGE_MODE=$mode" ;; esac
export GIT_AUTHOR_NAME=mige GIT_AUTHOR_EMAIL=mige@e2e.invalid GIT_COMMITTER_NAME=mige GIT_COMMITTER_EMAIL=mige@e2e.invalid
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);const r=new Function("v","return "+process.argv[1])(v);process.stdout.write(typeof r==="string"?r:JSON.stringify(r))})' "$1"; }
wait_for() { # wait_for SECONDS WHAT CMD...
  t=$1; what=$2; shift 2; i=0
  while ! "$@" >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt "$t" ] || die "timed out waiting for $what"; sleep 1; done
}

cmd_prepare() {
  wait_for 300 'the first boot' sh -c 'grep -q "\"phase\": *\"done\"" /root/.local/share/polyforge/workstation/first-boot.json'
  wait_for 120 'the daemon' pf --json ops status
  if [ "$mode" = local ]; then wait_for 120 'the local AIHub' curl -s -o /dev/null http://127.0.0.1:8420/api/v1/memories; fi
  wait_for 180 'Pi Web' curl -s -o /dev/null http://127.0.0.1:30141/
  # The seed's two harness CLIs on PATH (Pi Web looks claude up on PATH; the image does not link them).
  ln -sf /components/current/harness/claude/node_modules/.bin/claude /usr/local/bin/claude
  ln -sf /components/current/harness/pi/node_modules/.bin/pi /usr/local/bin/pi
  cat > /root/.pi/agent/models.json <<'J'
{"providers":{"fixture":{"baseUrl":"http://models.mige.test:8080/v1","api":"openai-completions","apiKey":"fixture-key","models":[{"id":"mige-model"}]}}}
J
  node -e 'const fs=require("fs"),p="/root/.pi/agent/settings.json",s=JSON.parse(fs.readFileSync(p,"utf8"));
    Object.assign(s,{defaultProvider:"fixture",defaultModel:"mige-model",defaultThinkingLevel:"off",retry:{enabled:false}});
    fs.writeFileSync(p,JSON.stringify(s,null,2))'
  mkdir -p /root/.claude
  cat > /root/.claude/settings.json <<'J'
{"env":{"ANTHROPIC_BASE_URL":"http://models.mige.test:8080","ANTHROPIC_API_KEY":"sk-ant-mige-fixture-not-a-key","DISABLE_TELEMETRY":"1","DISABLE_AUTOUPDATER":"1","DISABLE_ERROR_REPORTING":"1","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1"}}
J
  # A git identity, as on any machine that commits: the daemon commits the capsule chain with it (without one the
  # chain is never published and the export has no progress to carry).
  git config --global user.name mige && git config --global user.email mige@e2e.invalid
  # The fake harness: test/fakepi's claude persona, which calls the pf beside its own executable.
  chmod 0755 /opt/mige/fakepi
  ln -sf /components/current/bin/pf /opt/mige/pf
  mkdir -p /opt/mige/plans
  printf '#!/bin/sh\nFAKEPI_PLANS=/opt/mige/plans exec /opt/mige/fakepi "$@"\n' > /opt/mige/fakeclaude
  chmod 0755 /opt/mige/fakeclaude
  pf config set claude_bin /opt/mige/fakeclaude >/dev/null
  mkdir -p /workspace/.polyforge/workflows
  rm -rf /workspace/.polyforge/workflows/e2e-stub
  cp -r /opt/mige/lane/e2e-stub /workspace/.polyforge/workflows/
  (cd /workspace && pf workflows validate --workspace /workspace >/dev/null) || die 'the e2e lane does not validate'
  say "prepared ($mode, project $project)"
}

cmd_seed() {
  cd /workspace
  # Workspace files: plain, executable, nested, a name that conflicts on v0.3, and credential decoys.
  mkdir -p notes tools
  printf '# 迁移计划\n\nv0.2 工作区里的笔记。\n' > notes/plan.md
  printf 'todo: migrate\n' > notes/todo.txt
  printf '#!/bin/sh\necho mige-tool\n' > tools/run.sh && chmod 0755 tools/run.sh
  printf 'v0.2 版本的 conflict.md\n' > conflict.md
  printf 'MIGE_SENTINEL_ENV=1\n' > .env
  printf -- '-----BEGIN PRIVATE KEY-----\nMIGE-SENTINEL-PEM\n-----END PRIVATE KEY-----\n' > notes/deploy.pem
  mkdir -p /root/.ssh /root/.config/gh && chmod 0700 /root/.ssh
  printf 'MIGE-SENTINEL-SSH\n' > /root/.ssh/id_ed25519
  printf 'https://u:MIGE-SENTINEL-TOKEN@example.invalid\n' > /root/.git-credentials
  printf 'github.com:\n  oauth_token: MIGE-SENTINEL-GH\n' > /root/.config/gh/hosts.yml
  # A repository with a branch that was never pushed, a local change and an untracked file.
  rm -rf /srv/mige /workspace/.repo/demo /tmp/mige-seed
  git init -q --bare -b main /srv/mige/demo.git
  git clone -q /srv/mige/demo.git /tmp/mige-seed
  (cd /tmp/mige-seed && printf 'demo\n' > README.md && git add . && git commit -qm init && git push -q origin main)
  mkdir -p /workspace/.repo
  git clone -q /srv/mige/demo.git /workspace/.repo/demo
  (cd /workspace/.repo/demo && git checkout -qb feature/unpushed &&
    printf 'a\n' > a.txt && git add a.txt && git commit -qm 'unpushed 1' &&
    printf 'b\n' > b.txt && git add b.txt && git commit -qm 'unpushed 2' &&
    printf 'dirty\n' >> README.md && printf 'untracked\n' > new.txt)
  echo "repo_head=$(git -C /workspace/.repo/demo rev-parse HEAD)"
  # scratch: three entries, the export takes two of them.
  mkdir -p scratch/raw/20261201T000000Z-logs-ab12 scratch/sessions/20261202T000000Z-s1 scratch/tasks/t-1
  printf 'raw log\n' > scratch/raw/20261201T000000Z-logs-ab12/log.txt
  printf 'session notes\n' > scratch/sessions/20261202T000000Z-s1/notes.md
  printf 'task output\n' > scratch/tasks/t-1/out.txt
  # CLI sessions in /workspace (the Pi Web ones are made over HTTP by the client container).
  timeout 90 pi -p '丙：CLI 里的 Pi 会话' >/dev/null || die 'pi -p failed'
  IS_SANDBOX=1 timeout 120 claude -p '丁：CLI 里的 Claude 会话' >/dev/null || die 'claude -p failed'
  # AIHub data (local mode exports it as records; external mode keeps it on the team AIHub).
  acc=/tmp/mige-acc.md
  printf '## Acceptance\n\n- AC1 迁移后从第 2 步续跑 — carried by two\n\n## 分析\n\n- e2e 夹具：免分析\n' > $acc
  closed=$(pf --json file create --project $project --goal '迁移 e2e：已关闭的旧工单' --content @$acc | json v.id)
  pf file comment "$closed" --body '关闭前的评论' >/dev/null
  pf wrap "$closed" --note '已完成' >/dev/null
  registered=$(pf --json file create --project $project --goal '迁移 e2e：登记工单（未提交）' | json v.id)
  paused=$(pf --json file create --project $project --goal '迁移 e2e：走到第 2 步后暂停的工单' --bundle e2e-stub --content @$acc | json v.id)
  pf file comment "$paused" --body 'v0.2 上的评论' >/dev/null
  pf --json remember --project $project --type fact.e2e --title '迁移 e2e 记忆：端口' --tags e2e \
    '部署端口是 30141。recall 标记 mige-recall-token-1' >/dev/null
  pf --json remember --project $project --type doc.design --title '迁移 e2e 设计记忆' --work-item "$paused" \
    '设计正文。recall 标记 mige-recall-token-2' >/dev/null
  # The unfinished ticket: step one completes, step two stays running until the pause.
  printf '{"actions":[{"do":"envelope","id":"one","outcome":"completed"},{"do":"envelope","id":"two","silent":true}]}\n' > "/opt/mige/plans/$paused.json"
  pf submit "$paused" >/dev/null
  step_two() { pf --json watch "$paused" --once | json '(v.execution||{}).current_step||""' | grep -qx two; }
  wait_for 180 "$paused to reach step two" step_two
  sleep 3
  pf pause "$paused" >/dev/null
  paused_now() { pf --json file show "$paused" | json v.status | grep -qx paused; }
  wait_for 120 "$paused to pause" paused_now
  echo "closed=$closed"
  echo "registered=$registered"
  echo "paused=$paused"
  echo "paused_slug=$(pf --json file show "$paused" | json v.slug)"
  say 'seeded'
}

cmd_install_kit() {
  file=$1 sha=$2
  echo "$sha  $file" | sha256sum -c - >/dev/null || die 'the kit does not match its sha256'
  for d in /root/.pi/agent/skills /root/.claude/skills; do mkdir -p "$d" && tar -xzf "$file" -C "$d"; done
  test -f /root/.pi/agent/skills/export-v02/export-v02.mjs || die 'the kit did not unpack export-v02/'
  echo "exporter_sha=$(sha256sum /root/.pi/agent/skills/export-v02/export-v02.mjs | cut -d' ' -f1)"
  say 'kit installed'
}

cmd_export() {
  cats=$1 scratch=$2 out=${3:-}
  script=/root/.pi/agent/skills/export-v02/export-v02.mjs
  cd /workspace
  node "$script" probe > /opt/mige/probe.json || die "probe failed: $(head -c 400 /opt/mige/probe.json)"
  sha=$(json v.exporter.sha256 < /opt/mige/probe.json)
  if [ "$mode" = local ]; then
    pf ops auto off >/dev/null
  fi
  set -- build --expect-sha "$sha" --categories "$cats" --scratch "$scratch" --harness none --test-mark migrate-e2e
  if [ -n "$out" ]; then mkdir -p "$out"; set -- "$@" --out "$out"; fi
  node "$script" "$@" > /opt/mige/build.json || die "build failed: $(head -c 600 /opt/mige/build.json)"
  pkg=$(json v.package < /opt/mige/build.json)
  echo "package=$pkg"
  echo "package_sha=$(json v.sha256 < /opt/mige/build.json)"
  # No credential in the package: the decoys, the Cell's API key and the Pi/Claude config files' contents.
  key=$(sed -n 's/^api_key = "\(.*\)"$/\1/p' /root/.config/polyforge/cli.toml | head -1)
  plain=/tmp/mige-pkg.tar
  gzip -dc "$pkg" > $plain
  for needle in MIGE-SENTINEL MIGE_SENTINEL fixture-key sk-ant-mige-fixture "$key"; do
    [ -n "$needle" ] || continue
    if grep -aqF -- "$needle" $plain; then echo "credential_found=yes"; rm -f $plain; return 0; fi
  done
  rm -f $plain
  echo "credential_found=no"
  say "exported $pkg"
}

case ${1:-} in
  prepare) cmd_prepare ;;
  seed) cmd_seed ;;
  install-kit) shift; cmd_install_kit "$@" ;;
  export) shift; cmd_export "$@" ;;
  *) die "usage: v024.sh prepare|seed|install-kit FILE SHA|export CATEGORIES SCRATCH [OUT]" ;;
esac
