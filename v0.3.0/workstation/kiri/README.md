# Kiri 本机工作站种子

面向 Apple Silicon Mac，种子镜像平台固定为 `linux/arm64`。Linux 安装用同一个 `Containerfile` 以 `linux/amd64` 构建（见 [工作站安装](../README.md)）。启动入口要求 Kiri 已启动并且 Docker CLI 的 `kiri` context 指向本机 Unix socket。每条 Docker 命令都显式使用 `--context kiri`。参考 [Kiri 官方 README](https://github.com/libracoder/kiri#docker-commands)。

## 种子与信任来源

两个镜像构建都使用 `v0.3.0/` 作为上下文。`bundle-channel` 目录提供 `channel.json`，其中包含下载源 `origin`、频道根路径 `path` 和 Ed25519 公钥 `publicKeyPem`。签名私钥留在发布端。Kiri 种子复用 TypeScript 服务和 Web 构建产物。镜像不预装 Pi 和 Claude Code，构建时会核对这一点；它们由工作站设置页按需安装到 `$HOME/.local`。

为 `pf-artifact` 构建上下文准备三个条目。`pf` 是从 `v0.3.0-dev.14`（`713361a1a1aef6773f4494478238cf9e735c2e2a`）构建的二进制，版本与 Bundle 版本相同。用 `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 make dev-build VERSION=v0.3.0-dev.14 COMMIT=713361a1a1aef6773f4494478238cf9e735c2e2a OUT=/absolute/path/to/pf-artifact/pf` 生成内嵌 Console 资源和二进制。`workflows/` 和 `skills/polyforge/`（polyforge skill，须含 `SKILL.md`）取自同一个 Git 提交（例如 `git archive 713361a1 workflows skills/polyforge | tar -x -C /absolute/path/to/pf-artifact`）；镜像把 skill 放进种子工作站的 `skills/polyforge/`，与 Bundle ZIP 的 `station/skills/polyforge/` 同位。Kiri 构建会执行 `pf --json version` 核对版本和提交，并核对二进制的 SHA-256。

```sh
docker buildx build --platform linux/arm64 --target runtime --load \
  -f workstation/Containerfile -t polyforge-workstation-browser:kiri-arm64 .
docker buildx build --platform linux/arm64 --load \
  --build-context pf-artifact=/absolute/path/to/pf-artifact \
  --build-context bundle-channel=/absolute/path/to/channel-config \
  --build-arg WORKSTATION_IMAGE=polyforge-workstation-browser:kiri-arm64 \
  --build-arg PF_ARTIFACT_SHA256="$(sha256sum /absolute/path/to/pf-artifact/pf | cut -d ' ' -f 1)" \
  --build-arg PF_ARTIFACT_VERSION=v0.3.0-dev.14 \
  --build-arg PF_ARTIFACT_COMMIT=713361a1a1aef6773f4494478238cf9e735c2e2a \
  -f workstation/kiri/Containerfile -t polyforge-workstation-kiri:arm64 .
```

`HOME` 和 `node` 的 passwd 家目录来自 `workstation/Containerfile`，均为状态卷上的 `/var/lib/polyforge/station/home`，`PATH` 包含其中的 `.local/bin`。构建会核对这些值，并确认镜像不再设置 `PI_CODING_AGENT_DIR` 和 `CLAUDE_CONFIG_DIR`。

容器启动器在状态卷中保存初始 Bundle 和生效版本，先等 `pf` daemon 就绪，再提供工作站 HTTP 服务。配置和 daemon 数据保存在同一个状态卷的独立目录中。Cell 注册需要用户提供 AIHub 地址和密钥。内置 Workflow 可直接列出和校验。HTTP origin 检查与宿主机回环映射共同限制浏览器入口。

封装方用 `docker save` 导出单一版本的种子，并随受信任的应用资源提供 JSON 清单。可用 `node workstation/kiri/export-seed.mjs IMAGE NEW_OUTPUT_DIRECTORY` 生成 `seed.tar` 和 `seed-manifest.json`。工具先核对 `linux/arm64`，再按镜像 ID 导出和计算 SHA-256。Mac 薄壳打包时将 `PF_KIRI_SEED_DIR` 指向这个目录。`sha256` 是整个归档的 64 位小写十六进制 SHA-256，`imageId` 是该镜像的 Docker `.Id`（`sha256:` 加 64 位小写十六进制），`platform` 为 `linux/arm64`。清单与归档须来自独立的信任路径。比如由应用包固定清单，启动时读取归档并和清单核对。将任意归档与它自带的清单交给启动器无法建立信任。后续签名在线更新可在验证签名后，把已验证的清单交给同一个入口。

启动器将归档复制到私有临时目录并核对哈希，再把同一份快照交给 `docker load`。运行前还通过 CLI 校验镜像 ID 和平台，随后按 ID 运行并禁用拉取。原生 OCI 布局能否导入取决于目标 Kiri 对 `docker load` 的支持。打包约定采用 Docker save 格式。

## 启动脚本

`boot-station.sh` 先取得状态卷上的 `components/supervisor.lock`，同一状态卷的第二个容器会直接退出。随后以 `0700` 创建 `HOME`（已有目录也收紧到 `0700`），再启动 Bundle 启动器。Pi 和 Claude Code 的配置使用默认位置 `~/.pi/agent`、`~/.claude` 和 `~/.claude.json`。旧镜像设置了 `CLAUDE_CONFIG_DIR=<state>/claude`，Claude Code 把主状态文件放在 `<state>/claude/.claude.json`；不设置时它在 `~/.claude.json`。从旧镜像升级的状态卷，启动脚本依次执行四步迁移，每步只在目标不存在时把源移过去，从不覆盖已有配置：

1. `<state>/pi` → `~/.pi/agent`；
2. `~/.claude/.claude.json` → `~/.claude.json`（较早的启动只移了目录、没移这个文件时）；
3. `<state>/claude/.claude.json` → `~/.claude.json`（目录还没移时）；
4. `<state>/claude` → `~/.claude`。

每步是状态卷内的一次 rename，启动在任意两步之间中断（容器被杀、宿主机断电），下次启动会补完剩下的步骤。源本身是符号链接，或要经过符号链接目录（`<state>/claude`、`~/.claude`）才能读到时，这一步跳过，源留在原处，并在容器日志（stderr）记一行 `boot-station: left <源> in place: <链接> is a symbolic link`：移动链接会让配置继续指向另一棵目录树，跟随链接则会把那棵树里的文件搬走。需要时由管理员手动处理后重启。这段迁移是过渡代码，v0.3.0 首个正式 tag 发布后删除。

## 启动接口

调用方先注入 `PF_STATION_PASSWORD`，然后在 `v0.3.0/` 目录下用 Node 24 运行启动器。

```sh
node workstation/kiri/start.mjs /path/to/trusted-seed.json /path/to/seed.tar [PORT]
```

默认发布到 `127.0.0.1:30143`，容器端口为 `30141/tcp`。启动器确认 CLI 报告的回环映射，并在最多 30 秒内等待 `/api/web-auth` 返回预期的未登录状态。成功时 stdout 提供一行 JSON（`container`、`origin` 和 `url`）。本机选择与远端连接的调用方可以直接使用这份结果。Docker 管理员可以读取容器环境中的密码。

容器名固定为 `polyforge-kiri-workstation`。状态卷 `polyforge-kiri-state` 挂载到 `/var/lib/polyforge/station`，工作区卷 `polyforge-kiri-workspace` 挂载到 `/workspace`。启动器遇到已在运行的同名容器会返回失败，已有实例由调用方管理。通过 `docker --context kiri container stop polyforge-kiri-workstation` 停机后可重跑，两个卷会保留。映射或健康检查失败时，启动器尝试停止本次新建的容器。

## 在访达中查看与导出数据

两个卷都在 Kiri 的虚拟磁盘里（`~/Library/Application Support/Kiri/vm/data.img`），不在 Mac 的文件夹中。Mac 应用（`client/src/main/local-data.ts`）提供两项能力：

- 只读查看：Kiri 守护进程启动时把运行中容器的文件以只读 NFS 挂到 `~/Kiri/<容器名>/`（设置 `KIRI_NO_FINDER=1` 时不挂）。应用打开 `~/Kiri/polyforge-kiri-workstation/workspace[/<工作空间>]`；容器没在运行或挂载关着时打不开。
- 导出：选一个文件夹，生成 `polyforge-backup-<UTC 时间>.tar.gz`（0600），顶层是 `state/` 和 `workspace/`。导出期间本机容器 `docker pause`，同一镜像的一次性辅助容器（`--network none`，root，两个卷只读）经 `--mount type=bind` 写入该文件夹，先写临时名，校验 gzip 后改名，最后 `unpause`。文件夹须在个人文件夹或 `/Volumes` 下，路径不能含逗号、双引号或换行。**备份含 AIHub Token、模型密钥和登录凭据，按密码保管。**

恢复（手工，在 Mac 终端执行）。`B` 是导出的文件，`IMG` 在应用运行时取：

```sh
D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"
B="$HOME/Documents/polyforge-backup-20261201T074512Z.tar.gz"
IMG=$("$D" --context kiri container inspect polyforge-kiri-workstation --format '{{.Image}}')
```

1. 设目标卷名 `S`、`W`：`~/Library/Application Support/polyforge-client/kiri-deployment/deployment.json` 存在时取其中 `deployment.volumes` 的 `state`、`workspace`，否则 `S=polyforge-kiri-state W=polyforge-kiri-workspace`。只想核对备份内容时，用两个不存在的新名字（例如 `S=polyforge-restore-state W=polyforge-restore-workspace`），并跳过第 3 步。
2. 退出 Polyforge（容器停止并删除，卷保留），再确认归档可读：`tar -tzf "$B" > /dev/null`。
3. 删除要替换的两个旧卷（会丢掉其中的现有数据；需要时先导出一份）：`"$D" --context kiri volume rm "$S" "$W"`。
4. 建卷并解包：

```sh
"$D" --context kiri volume create "$S"
"$D" --context kiri volume create "$W"
"$D" --context kiri run --rm --network none --user 0:0 --entrypoint /bin/tar \
  --mount "type=bind,src=$(dirname "$B"),dst=/from,readonly" \
  --mount "type=volume,src=$S,dst=/to/state" --mount "type=volume,src=$W,dst=/to/workspace" \
  "$IMG" --extract --gzip --file="/from/$(basename "$B")" --directory=/to --numeric-owner --same-owner --same-permissions
```

5. 重新打开 Polyforge。

## 资源上限

Kiri VM 的 CPU 和内存上限由 Mac 应用（`client/src/main/local-resources.ts`）用环境变量交给自带的 Kiri：本机启动时 `kiri engine start` 带上 `KIRI_CPUS`、`KIRI_MEMORY_MIB`，它新起的守护进程继承这两个变量，优先于 Kiri 自己的设置（`~/.kiri/vm.json`，应用不改它）。默认取这台 Mac 的 70%（核数向下取整、至少 1；内存向下取整，单位 MiB）。在「设置 → 主机」里改过的值存在 `~/Library/Application Support/polyforge-client/local-resources.json`（0600）。允许范围：CPU 1 到核数；内存 2048 MiB 到总内存的 90%，因为 Kiri 对 `KIRI_MEMORY_MIB` 原样使用、不做夹取。

- 守护进程只在启动时读这两个变量，`kiri engine restart` 只重启 VM、不重启守护进程。所以「重启本机」的顺序是：停本机容器；找出 `ps` 里正好以自带 kiri 运行 `daemon` 的进程（`…/kiri-runtime/Kiri.app/Contents/MacOS/kiri daemon`，按完整路径比对），发 SIGTERM，30 秒还没退出再发 SIGKILL；然后重新 `engine start`，再启动容器。
- 本机启动时，如果守护进程是自带的、Kiri 报告的值（`docker info` 的 NCPU 和 MemTotal）和设定的不一致，并且 VM 里没有运行中的容器，就按上面的顺序顺带重启一次守护进程。VM 里有别的容器在跑时不重启，设置页显示「未生效」。MemTotal 会比上限低几个百分点：只要不高于上限、也不比上限低 6% 以上（最少放宽 256 MiB），就算一致。
- 守护进程如果是其他 Kiri 启动的（任何别的 `…/kiri daemon`，比如用户自己装的 Kiri.app），应用不发信号，设置页照实显示，上限要在那个 Kiri 自己的设置里调。两边共用 `~/.kiri`，也共用同一个守护进程和同一台 VM：谁先启动守护进程，就用谁的上限。重启自带守护进程时，VM 里用户自己的容器也会停（设了重启策略的容器会在守护进程重新启动后恢复）。

手工核对：

```sh
D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"
"$D" --context kiri info --format '{{.NCPU}} {{.MemTotal}}'
ps -A -ww -o pid= -o args= | grep 'kiri daemon'
```

## 工作站 Bundle 更新

Mac 的「工作站 → 检查本地工作站更新」（`⌘⇧U`）会通过容器内的 Bundle 启动器查询版本。Bundle 在校验签名与摘要后解压到版本目录，等工作站空闲再切换并重启服务。只有健康检查通过才提交新版本。启动器用 `PF_STATION_ORIGIN` 的 Host 和 Origin 登录工作站并取得维护租约，因此 Kiri 的回环 HTTP 和 Linux 的 HTTPS 安装都能升级。开发频道的构建与发布见 [Bundle 打包](../bundle/README.md)。测试频道的版本使用同一数据格式。

构建开发频道种子时，可向 `workstation/kiri/Containerfile` 传入 `--build-arg PF_BUNDLE_VERSION=0.3.0-dev.2`，将实际 Bundle 版本写入镜像的 `seed/bundle-version`。冷启动复用状态卷时，只要显式标记比卷内已提交版本更新就试启动种子；种子的 `pf` 可以与卷内已提交的不同。种子的工作站服务须能直接读取现有会话。试启动只在健康检查下进行，通过后才切换并开放 HTTP 服务，失败或提交前中断时恢复上次提交的版本（诊断 `seed-adopted` / `seed-rolled-back`）。该过程保留状态卷、配置和会话数据。

```sh
docker --context kiri exec polyforge-kiri-workstation node /opt/polyforge/bootstrap/bundle.mjs check
docker --context kiri exec polyforge-kiri-workstation node /opt/polyforge/bootstrap/bundle.mjs upgrade 0.3.0-dev.2
```

## 基础镜像更新清单签名

从已导出的种子目录生成更新清单和分离签名。发布时把归档、清单和签名放在同一个受信任的 HTTPS 源。签名私钥由离线签名端保管，应用只携带公钥。

```sh
node workstation/kiri/sign-update.mjs ./seed 0.3.1 https://updates.example.com \
  https://updates.example.com/arm64/seed.tar ./signed-update < ed25519-private.pem
```

命令核对种子归档的 SHA-256，输出 `seed.json` 和 `seed.json.sig`。应用下载后按这组签名和摘要验证归档。

## Linux fixture 验证

```sh
node --test workstation/kiri/start.test.mjs workstation/kiri/boot-station.test.mjs
node --test workstation/bundle/runtime.test.mjs
```

`boot-station.test.mjs` 用假 `node` 运行启动脚本，覆盖 `HOME` 权限、一次性迁移（含 `.claude.json`）、重复启动、在每次 rename 后杀掉启动再重启、符号链接源的跳过与日志、监督锁和 `pf` 入口。`runtime.test.mjs` 覆盖 Bundle 启动器的签名、解压、种子采用（`pf` 相同或不同、健康或回退），并在私有网络命名空间中用假 pf 和假工作站跑完 HTTPS origin 下的升级与维护租约，以及旧卷遇到新种子（`pf` 不同）时的冷启动采用与健康失败回退（需要 `unshare --map-root-user --net` 和 `ip`，否则跳过这四项）。`start.test.mjs` 以 shell shim 拦截 Docker CLI，使用合成归档和回环 HTTP fixture。覆盖归档快照校验、固定 context、按镜像 ID 启动、卷与端口参数、健康重试和失败清理。Apple Silicon 真机验收还需核对 Kiri 的 `load`、inspect 输出、`run` flags、实际回环转发范围、卷可写性和重启后的数据保留。
