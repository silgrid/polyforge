# Kiri 本机主机镜像

面向 Apple Silicon Mac，主机镜像平台固定为 `linux/arm64`。Linux 安装用同一个 `Containerfile` 以 `linux/amd64` 构建（见 [工作站安装](../README.md)）。启动入口要求 Kiri 已启动并且 Docker CLI 的 `kiri` context 指向本机 Unix socket。每条 Docker 命令都显式使用 `--context kiri`。参考 [Kiri 官方 README](https://github.com/libracoder/kiri#docker-commands)。

## 构建

主机镜像分两层构建，上下文都是 `apps/`：

| 层 | 文件 | 内容 |
|---|---|---|
| 基础镜像 B | `base/Containerfile` | Ubuntu 24.04 与 `ca-certificates`，用户 `node` 与状态目录，没有产品的解释器或工具（Node 随 Bundle，git、python3 等是 station 首启后后台装的默认系统软件包），label `ai.silgrid.polyforge.base=1`、`…base.level`（见 [基础镜像 B](base/README.md)）。每个 level 只构建一次，之后按镜像 ID 复用 |
| 主机镜像 | `Containerfile` | `FROM` B，加 `/opt/polyforge/bootstrap/`：stage 0 `bootloader`（Go 静态程序，`cmd/bootloader`；也是容器引擎的启动门 `bootloader engine-gate`）、`enter-station.sh`、新格式 `channel.json`、`base.json`（level 5、stage0 3）；不带种子，也不带产品自己的 Node（[两级启动器契约 §I1.1 与附录 B、I](../boot/CONTRACT.md#i11-镜像内文件optpolyforgebootstrap只读层)） |

Mac（Kiri）用 `linux/arm64`，Linux 安装用 `linux/amd64`，是同一个 `Containerfile`。B 的 label 由主机镜像继承：`export-base.mjs` 只导出带这两个 label 的镜像，`start.mjs` 也只回收带 label 的镜像。

主机镜像的输入：

| 输入 | 内容 |
|---|---|
| `--build-context base=…` | B，按 digest 钉住：`oci-layout:///<目录>@sha256:<manifest digest>`，B 构建时加 `--output type=oci,dest=<目录>,tar=false`（buildx `docker-container` builder 看不到本机 Docker 的镜像，按 ID 引用不可用）|
| `--build-context bootloader=…` | 目录，里面是本架构的 stage 0 静态程序 `bootloader`（`GOARCH=<arch> make bootloader-build OUT=<目录>/bootloader`） |
| `--build-context bundle-channel=…` | 含 `channel.json` 的目录（新格式，契约 §I6.2：`channel`、`origins`、`root`、`keyId`、`publicKeyPem`）。签名私钥留在发布端 |
| `PF_IMAGE_VERSION` | 镜像自己的版本（构建它的那次发布），写进 `base.json`；与卷上的 Bundle 无关 |
| `PF_REVISION` | 可选，源码版本 label `org.opencontainers.image.revision` |
| `PF_CHANNEL_KEY_ID` | `channel.json` 的 `keyId` 必须等于它。默认 `dev-1a312310322d2bf5`（dev 频道）；只有用测试密钥签名的一次性测试镜像才传别的值 |
| `PF_BASE_LEVEL` | 镜像的 level，默认 `5`，必须等于 `bootloader` 自己的等级（不等时 `self-check` 报 `image-invalid`，构建失败）；写进 `base.json` 与 label（`base/test-in-image.sh --host` 核对二者相同） |

```sh
cd apps
docker buildx build --builder BUILDER --platform linux/arm64 \
  --output type=docker,name=polyforge-base:l3-arm64 --output type=oci,dest=/abs/b-oci-arm64,tar=false \
  -f workstation/kiri/base/Containerfile .
digest=$(node -p "require('/abs/b-oci-arm64/index.json').manifests[0].digest")
docker buildx build --builder BUILDER --platform linux/arm64 --load \
  --build-context "base=oci-layout:///abs/b-oci-arm64@$digest" \
  --build-context bundle-channel=/abs/channel-config \
  --build-context bootloader=/abs/bootloader-arm64 \
  --build-arg PF_IMAGE_VERSION=0.3.0-dev.29 --build-arg PF_BASE_LEVEL=5 \
  -f workstation/kiri/Containerfile -t polyforge-host:0.3.0-dev.29-arm64 .
TMPDIR=/abs/shared-tmp workstation/kiri/base/test-in-image.sh polyforge-host:0.3.0-dev.29-arm64 --host
```

镜像从 stage 0 第 2 版起**不带种子 Bundle**（[契约附录 B](../boot/CONTRACT.md#附录-b-stage-0-第-2-版无种子的单一引导2026-12-03owner-批准去种子单一引导)）：空卷首启时 stage 0 从 `channel.json` 的频道下载并验签最新 Bundle（与在线更新同样的校验），装好再启动；已有卷离线照常启动。构建分两个阶段：

1. `bootstrap` 阶段（不进最终镜像）：复制 `bootloader`（构建上下文 `bootloader`：发布工具 pf 步骤编出的本架构静态程序）、`enter-station.sh`、`channel.json`，用 `printf` 写 `base.json`（`level`、`version` = 构建它的发布、`platform`、`stage0: 3`；不靠任何解释器）。
2. 最终镜像只加两层：一条 `COPY` 把整个 `/opt/polyforge/bootstrap/` 复制进来，一条不联网的 `RUN` 自检：架构；没有 node、python3、unzip（stage 0 与首装都不需要）；`channel.json` 的 `keyId`；环境里没有 `PF_BOOT_*`；建 `/usr/local/bin/pf` → `bootloader`；镜像里**没有**名为 `pf` 的普通文件、没有 `seed/`、`/opt/polyforge/service`、`/opt/polyforge/web`；bootstrap 正好 4 个文件；`bootloader self-check` 的输出逐字节是预期的（它自己核对 `base.json` 的 level 与 stage0 是它自己的）；PATH 上没有 `pi`、`claude`；状态目录与 `HOME`、`/tmp` 为空。label `ai.silgrid.polyforge.base.level` 写镜像的 level（`PF_BASE_LEVEL`），另加 `ai.silgrid.polyforge.stage0=3`。

最终镜像设置 `NODE_ENV=production`、`XDG_CONFIG_HOME=<state>/polyforge-config`、`POLYFORGE_DATA_DIR=<state>/polyforge-data`；`PF_STATION_HOST/PORT/WEB` 由 stage 1 传给 station（`launcher/components.mjs`），镜像不再设置。Web 页面在发布端构建（`client/` 的 `npm run build:web`），只以签名的 `web` 组件进入镜像，镜像构建不再编译 client。npm 的全局配置在 B 的私有 Node 目录（`base/README.md`）；产品自己不再用它：stage 0 是 Go 程序，pf 与 station 跑在各自 release 的 `runtime/bin/node` 上。Pi 和 Claude Code 不预装，由工作站设置页按需安装到 `$HOME/.local`；Polyforge skill 与 Pi 扩展只在 Bundle 的 `station/` 里。

`base/test-in-image.sh IMAGE --host [--key-id ID] [--bundle DIR]` 在构建好的镜像里跑发布前的检查（9 道）：label（含 stage0）、`base.json`、`channel.json` 的 `keyId`（默认 dev key）、无种子、`bootloader self-check`、离线 `status`（node 身份、Mac 的 root + `PF_STATION_USER=0:0`、root + `PF_STATION_USER=1000:1000` 三种）、断网首启（backoff，`install.reason` download-network，不选任何 release）、本地测试频道首启（`base/test-channel.mjs`：测试向量密钥签的假 stage 1 Bundle，侧车容器提供，频道 channel.json 只挂到这一个容器；下载、验签、安装、READY、`docker stop --time 90` 退出码 0；`TMPDIR` 必须是 Docker 守护进程看得到的目录）、原生冒烟（`base/native-smoke.mjs`，用 `--bundle` 里 runtime 组件的 Node、以 `node` 身份、断网：逐个 `require` `--bundle DIR` 里各组件 ZIP 解开后的全部 `.node`，再跑 `git --version`、`ssh -V`、`node -e` 并核对 `process.arch`；不给 `--bundle` 只跑这三条命令），再以 `node` 身份在镜像里跑 stage 0、stage 1、kiri 与 service 的测试（细节见脚本头注释）。镜像架构与本机不同（x86 上经 QEMU 跑 arm64）时只跑门禁，不跑这些测试组：QEMU 下的结果不作数，arm64 的测试组在真 Mac 上跑。`native-smoke.test.mjs` 在本机用假 git、ssh 测它：加载不了的 `.node`（任意深度，不跟符号链接）会让它失败并写出文件名，`node -e` 的架构不符、git 缺失、ssh 不是 OpenSSH 都失败，用法错误退出 2。

镜像默认以 `node` 运行，入口是 `enter-station.sh`。主机只以 root 运行（rc.1 起，polyforge#321，见[主机用户](../README.md#主机用户)）：两种长期运行的启动都以 root 进入、给出 `PF_STATION_USER=0:0`、`IS_SANDBOX=1` 和 `HOME=/root`，把状态目录里的 `home/` 绑定到 `/root`，并且是特权容器（dev.31，入口要起容器引擎的启动门，见下节）：Mac 的 `start.mjs` 加 `--privileged --user 0:0`，Linux 安装器的 Compose 配置以 root 启动容器（`privileged: true`）。入口把 root 的 passwd 家目录改为 `HOME`（已是就不改），然后以同一进程运行 `bootloader boot`，`--init` 的 tini 仍是 PID 1；stage 0、stage 1、station 都是 root。`PF_STATION_USER` 不是 `0:0` 时入口报错退出（`the host runs as root only: …`）；没有它时（一次性辅助容器）原样运行命令。容器以 root 启动，所以不带 `--user` 的 `docker exec` 是 root：应用更新用的 `bootloader status`、`check`、`upgrade` 和迁移时往本机写包的 `docker exec`（`client/src/main/migration-pump.ts`，带 `--user 0:0`）都是 root。`start.mjs` 的一次性 stage 0 容器（离线 `status`、revert）是 `docker run --user 0:0`、带 `PF_STATION_USER=0:0`、不特权，同样是 root。

### 容器引擎的启动门（`bootloader engine-gate`）

容器引擎 Kiri 必须以 root 运行（stage 0、stage 1、station 和工单步骤也都是 root）。入口在运行启动脚本之前，若容器是特权的（这个 root shell 的有效能力里有 `CAP_SYS_ADMIN`），先用 `setsid -f` 在独立会话里起 `/opt/polyforge/bootstrap/bootloader engine-gate --state <状态目录> --owner 0:0`（套接字属 root；实现 `internal/bootloader/gate.go`）。不是特权容器，或没有 `PF_STATION_USER`（镜像自己的 `node` 启动，例如 dev.31 之前的 Mac 应用起的本机），就没有门，引擎开不了。

- **套接字**：`/run/polyforge/engine.sock`，属主机用户、`0600`。主机用户的任何进程都能连，包括工单步骤的 agent；门只做一件事，所以这不比引擎套接字本身多给什么。
- **请求**：一条连接一次运行，第一行只能是 `{"run":"<x.y.z>"}`，别的都回答 `request-invalid`。门运行 `<状态目录>/containers/bin/<版本>/kiri daemon`：`kiri` 与旁边的 `kiri-init` 必须是可执行的普通文件，真实路径就是这个路径（状态目录之下不许有符号链接），否则 `engine-not-installed`；参数（`daemon`）和环境（`PATH` 以该版本目录开头、`HOME=<状态目录>/containers/home`、`LANG`、`KIRI_SOCKET=/run/kiri/docker.sock`、`KIRI_SOCKET_GROUP=<主机用户的组>`、容器环境里的代理变量）写死，调用方给不了参数、路径或环境；同时只跑一个（`engine-busy`）。
- **数据**：每次运行前建 `<状态目录>/containers/home`、`lib`（root、`0700`），`/var/lib/kiri` 链到 `lib`（已有别的目录时 `engine-data-invalid`），`/var/run/docker.sock` 不存在时链到引擎套接字。
- **停止**：连接一结束（stage 1 半关、退出或崩溃），门对引擎发 SIGTERM，140 s 后对它的进程组发 SIGKILL；引擎退出后回答 `{"exit":{"code","signal"}}` 再关连接。门自己收到 SIGTERM 时同样停引擎再退出。
- **日志**：门的几行 `engine-gate <码>` 进容器日志；引擎的输出经连接交给 stage 1，写进 `<状态目录>/containers/engine.log`。
- **测试**：`engine-gate.test.mjs`（驱动编好的 `bootloader engine-gate`，假 kiri，系统路径放在 `--root` 下，`--root` 只给测试用，入口从不传）、`enter-station.test.mjs`（以 root 在 `unshare --mount` 里以 `PF_STATION_USER=0:0` 起，不以 root 运行时该例失败而不跳过；特权时门在独立会话里起、去掉 `CAP_SYS_ADMIN` 或没有 `PF_STATION_USER` 时不起；`PF_STATION_USER` 不是 `0:0` 时拒绝）、`launcher/test/container-engine.test.mjs`（真门加 stage 1）；`service/test/containers-image.sh` 在特权容器里跑真 Kiri。

stage 0 在状态卷中保存下载的 release 和生效版本，先等 `pf` daemon 就绪，再提供工作站 HTTP 服务。配置和 daemon 数据保存在同一个状态卷的独立目录中。在设置里启动内置 AIHub 后，它自动绑定为默认 Cell（见 [二级启动器：内置 AIHub](../launcher/README.md#运行时内置-aihub)）；连接其他 AIHub 的 Cell 需要用户提供地址和密钥。内置 Workflow 可直接列出和校验。HTTP origin 检查与宿主机回环映射共同限制浏览器入口。

## 基础镜像与信任来源

Mac 的主机镜像（dev.31 起，MACSPLIT，owner 2026-12-03）**不在应用里**：发布把 arm64 镜像作为分发频道的 `base/arm64` 发出（`tools/release` 的 images 步骤用 `export-base.mjs` 导出，签名信封 `base/arm64/manifest-<v>.json`，保留规则同 `base/amd64`），Mac 应用首次启动和「升级镜像」时下载、按信封核对 sha256 后存到 `~/Library/Application Support/polyforge-client/host-base/`（`client/src/main/host-base.ts`：`base.json` 与 `<sha256>.tar.zst`），再交给启动器。应用里的 `Polyforge.app/Contents/Resources/kiri/` 只有 `start.mjs`（本目录的启动器，只依赖 Node 内置模块）、Kiri 运行时和 `release.json`（本包的发布版本与要求的最低 base level）。镜像里只有 base 与 stage 0，**没有 Bundle**（契约附录 B）：第一次启动（空卷）要联网，stage 0 从分发频道下载最新 Bundle，启动器的健康门在 `state: installing` 期间顺延（同试运行，上限 2000 秒），一直下载失败则报「The first start needs the network …」（应用里统一显示「无法启动本机…首次启动需要联网…」）。`base.json` 另带 `stage0`（`export-base.mjs` 从镜像 label 读）。启动器读的两样：

| 文件 | 内容 |
|---|---|
| `base.json` | 受信任的清单，见下表（Mac 应用由频道信封的 payload 写成） |
| `base.tar.zst`（应用里是 `<sha256>.tar.zst`） | 镜像存档（构建时 BuildKit 写出，带 `index.json`）的 zstd 压缩 |

用 `node workstation/kiri/export-base.mjs IMAGE VERSION SAVED_ARCHIVE NEW_OUTPUT_DIRECTORY` 生成这两个文件（需要 Docker CLI、`tar` 和 `zstd`）。`SAVED_ARCHIVE` 是构建该镜像时 BuildKit 写出的存档（`docker buildx build --output type=docker,dest=<文件>`），不是 `docker save`：引擎的 save 不一定带 `index.json`（Kiri 自带的 CLI 不带；主机终端里的 `docker` 包装会补齐，polyforge#323）。它只接受 `linux/arm64`、带 label `ai.silgrid.polyforge.base=1` 与 `ai.silgrid.polyforge.base.level=<正整数>` 的镜像（基础镜像 B 的 label，上层镜像继承），核对存档正是 inspect 得到的 ID（`manifest.json` 只有一项、config 是该 ID；`index.json` 只有一个 manifest；导出期间 tag 被改也不会换成别的镜像），`zstd -19 -T0`（多线程）压缩后再用 Node 自带的 zstd 解回、核对与导出的字节相同（start.mjs 用的是同一个解码器），最后写 `base.json`（0600）。输出目录必须不存在，失败时整个删除。退出码：0 成功（stdout 一行 `{"manifest","archive"}`），1 失败，2 用法错误。发布的 images 步骤用它导出 arm64 镜像，归档改名为频道文件 `polyforge-base-<v>-arm64.tar.zst`，`base.json` 加上 `manifestDigest` 作为该文件的描述；频道信封的 payload 带同样的 `level`、`stage0`、`imageId`、`sha256`、`size`、`rawSize`。

`base.json`（键正好这 8 个）：

| 键 | 规定 |
|---|---|
| `schema` | `1` |
| `platform` | `linux/arm64` |
| `version` | 镜像版本（如 `0.3.0-dev.26`，Bundle 的版本规则） |
| `level` | 镜像 level：它的 stage 0 的等级（Bundle 清单 `requires.base` 对照的整数，Go 写的 stage 0 为 5），取自 label |
| `imageId` | Docker `.Id`，`sha256:` 加 64 位小写十六进制 |
| `sha256` | `base.tar.zst` 的 SHA-256，64 位小写十六进制 |
| `size` | `base.tar.zst` 的字节数（≤ 2 GiB） |
| `rawSize` | 解压后 tar 的字节数（≤ 8 GiB） |

信任来自频道的签名：Mac 应用用内嵌的频道公钥验过 `base/arm64` 信封，按其中的 `sha256`、`size` 核对下载的归档后才写 `base.json`（与本机主机密码同在应用的 userData，同一信任边界）；启动器只认清单里的镜像 ID，从不读 Kiri 报告的 tag（Kiri 的 `docker load` 是否保留 tag 未验证）。把任意归档与它自带的清单交给启动器无法建立信任。

Kiri 里已有 `imageId`（`image inspect` 报告同一 ID 且平台为 `linux/arm64`）就直接用，不读归档。没有时：打开归档（必须是普通文件、大小等于 `size`），边算压缩字节的 SHA-256 边解压，写进私有临时目录（0700）里的 tar（0600），解出的字节数超过 `rawSize` 立即中止；SHA-256 与 `rawSize` 都相符才交给 `docker load --input`，随后删除临时目录，再 inspect 核对 ID 和平台。之后一律按 ID 运行并禁用拉取。

## 启动脚本

`bootloader boot` 先以 `0700` 建 `components/` 和 `HOME`（已有的 `HOME` 也收紧到 `0700`），再取得状态卷上的 `components/supervisor.lock`（`flock`，持有到进程结束），同一状态卷的第二个容器以退出码 3 `lock-held` 直接退出（[契约 §I1.1、§I1.12、附录 I](../boot/CONTRACT.md#i11-镜像内文件optpolyforgebootstrap只读层)）。以 `pf` 的名字调用（`/usr/local/bin/pf` 链接）时就是 `bootloader run-pf`。

Pi 和 Claude Code 的配置使用默认位置 `~/.pi/agent`、`~/.claude` 和 `~/.claude.json`。旧镜像设置过 `PI_CODING_AGENT_DIR=<state>/pi` 与 `CLAUDE_CONFIG_DIR=<state>/claude`；从这些状态卷搬到默认位置的一次性迁移不在启动脚本里，由 stage 1 每次启动时执行（`launcher/legacy-home.mjs`，四步 rename，只在目标不存在时移动，符号链接源留在原处并在容器日志记 `launcher: left <源> in place: <链接> is a symbolic link`）。这段迁移是过渡代码，v0.3.0 首个正式 tag 发布后删除。

## 启动接口

调用方先注入 `PF_STATION_PASSWORD`，然后在 `apps/` 目录下用 Node 24 运行启动器。

```sh
node workstation/kiri/start.mjs /path/to/base.json /path/to/base.tar.zst /path/to/host-image.json [PORT]
```

退出码：0 已启动，stdout 一行 JSON（`container`、`origin`、`url`、`image`）；1 失败（stderr 一行原因，不含密码；没有容器在运行）；2 用法错误。Mac 应用不走 CLI，而是在 Electron 的 Node 里调用 `startLocal({ base, archive, hostImage, dockerPath, endpoint, password, owner, aihubDefault })`（`client/src/main/local-workstation.ts` 的 `localStartOptions`），`hostImage` 是 `~/Library/Application Support/polyforge-client/host-image.json`，`base`、`archive` 是同目录下 `host-base/` 里存的镜像（dev.31 起，见上「基础镜像与信任来源」）。启动器的试运行与回退照旧：换来的新镜像（首次下载或「升级镜像」）没通过健康门就回到上一镜像（`reverted`），之后同一镜像不再试（`held`），直到频道有别的镜像。

默认发布到 `127.0.0.1:30143`，容器端口为 `30141/tcp`；同一容器端口再发布到下一个端口 `127.0.0.1:30144`，作为主机的预览来源（`PF_STATION_PREVIEW_ORIGIN=http://127.0.0.1:30144`，网页标签从这里载入开发页，与主机页不同源；station 按 Host 区分，见[主机服务说明](../service/README.md)「预览来源」）。给了 `PORT` 时预览端口是 `PORT+1`。启动器确认 CLI 报告的正好是这两条回环映射，再过健康门。这两项进了容器的配置标签，所以升级到带预览端口的应用后首次启动会重建容器；退回旧应用时它算出的标签不同，同样重建为只发布一个端口的容器。Docker 管理员可以读取容器环境中的密码。

内置 AIHub 的三个环境变量与密码同法进入容器：只写在 Docker CLI 进程的环境里，`docker run` 只带 `--env 名称`，值不上 argv。

- `PF_STATION_OWNER_LOGIN`、`PF_STATION_OWNER_NAME`：Mac 账户的登录名和全名（`/usr/bin/id -F`，取不到用登录名；`client/src/main/mac-owner.ts`），内置 AIHub 第一次启动时据此建管理员。
- `PF_STATION_AIHUB_DEFAULT=on`：状态卷里还没有 `aihub/state.json` 时，内置 AIHub 默认启动。

CLI 方式从调用方环境读这三项；`startLocal` 接收 `owner: { login, name }` 和 `aihubDefault: true`。含控制字符或超过 256 字节的值不传，`PF_STATION_AIHUB_DEFAULT` 只认 `on`。Mac 应用同时传 owner 和 `aihubDefault: true`：状态卷里还没有 `aihub/state.json` 时内置 AIHub 默认启动；在设置里停止后以文件为准。内置 AIHub 的数据在状态卷的 `aihub/` 下，运行时说明见 [二级启动器：内置 AIHub](../launcher/README.md#运行时内置-aihub)。

容器名固定为 `polyforge-kiri-workstation`，带 label `ai.silgrid.polyforge.host=1`，以 `--privileged --user 0:0` 启动并带 `PF_STATION_USER=0:0`、`IS_SANDBOX=1`、`HOME=/root`（主机用户是 root，见「启动脚本」上方关于入口的说明与下文「主机用户 root 与卷的交接」）。状态卷 `polyforge-kiri-state` 挂载到 `/var/lib/polyforge/station`，工作区卷 `polyforge-kiri-workspace` 挂载到 `/workspace`。

状态卷里的 `home/` 另外绑定到 `/root`（rc.1 起，polyforge#321），只绑 `home/`，不把整卷放进 `~`：要新建容器时（保留下来的容器照旧启动，不读这些），`start.mjs` 先 `volume create polyforge-kiri-state`（卷已在时什么都不做），再 `volume inspect --format {{.Mountpoint}}` 取卷在 Kiri 里的目录（必须是不含控制字符、逗号和 `..` 段的绝对路径，否则不起容器），新建容器前用一次性 root 容器（`homeArgs`，不联网）以 `0700` 建好 `home/`（是符号链接时拒绝，启动失败、提示再启动一次），然后 `--mount type=bind,src=<Mountpoint>/home,dst=/root`。不用 `--mount type=volume,…,volume-subpath=home`：Kiri 接受这个参数却忽略它，把整个卷挂到 `/root`。绑定源不在时 `docker run` 失败，不会出现空的 `/root`。`/root` 和 `/var/lib/polyforge/station/home` 是同一个目录。参数变了，配置标签随之变：dev.31 的应用建的容器在更新后的第一次启动时被替换（与换镜像相同），卷里的东西不动；标签里挂载源记成固定词，Mountpoint 不进指纹。失败的升级退回上一个镜像（`reverted`、`held`）时不带这条挂载和 `HOME=/root`（`PF_STATION_USER=0:0`、`IS_SANDBOX=1` 照带）：上一个镜像可能是 dev.31 的，它的 station 见到状态目录外的 `HOME` 就当作镜像过旧、锁住设置；镜像自己的 `HOME` 就是同一个目录。真 Mac 上的 Kiri 要按真机清单再核对一次这个绑定。

容器退出只停不删，配置变了才重建（dev.31，与 Linux 的 Compose 一致）：

- 不带 `--rm`，带 `--restart unless-stopped`：应用退出时 `docker stop --time 90` 停下的容器保持停止，引擎守护进程重启后也不起来；没被手动停过的（例如应用崩溃后留下的，或后台持续运行模式下应用退出后照跑的，rc.2 HOST-BACKGROUND，见 [Mac 应用说明](../../client/README.md)「运行方式」）在引擎起来时由 Kiri 拉起；主进程崩溃时 Kiri 退避重启它。应用从不停 Kiri 守护进程（「重启本机」换资源上限时除外），所以应用退出后引擎和没停的容器照跑。
- label `ai.silgrid.polyforge.config` 是容器的「配置指纹」：`docker run` 全部参数加上 station 环境变量的值（密码、owner、内置 AIHub 默认值）的 SHA-256。label 里只有摘要，不含原文；密码是应用存在 `userData` 里的 32 字节随机数，每次启动相同（`client/src/main/local-auth.ts`），所以指纹稳定。
- 启动时先按名字查容器（`container inspect … polyforge-kiri-workstation`）：指纹相同时，停着的就 `container start`（起不来就按下一条换掉），在跑的直接接管；两种都要过同一道健康门。指纹不同（换镜像，也就是试运行与回到上一镜像；改了参数、用户、密码或 owner），或不是这个启动器建的，就先 `container stop --time 90` 再 `container rm`，然后交接卷（只在新建前做，见下节），再 `docker run`。找到的容器正在运行时（后台模式或崩溃留下的），接管前在 stderr 写一行 `kiri-start adopt`，换掉前写一行 `kiri-start replace-running`；Mac 应用只认这两行原文，在启动页第 3 步下分别显示「正在接管后台运行的本机…」和「本机正在后台运行，这个版本需要重启它，会话会短暂中断…」。停着的容器不写。
- 映射或健康检查失败时，启动器以 `container stop --time 90`（stage 0 的停止宽限）停下这次起来的容器并 `container rm`，下次启动重新建。
- 「重启本机」（改 Kiri 资源上限，只动虚拟机，不改容器参数）、更新应用（参数没变时）都是 `container start`；「升级镜像」换了镜像，所以重建并按试运行处理；Bundle 更新在容器里做，不碰容器。镜像回收不带 `--force`：容器（停着的也算）正在用的镜像删不掉，换镜像时先删了旧容器，旧镜像在下次回收时删掉。用 apt 装进容器的系统软件包（设置 › 主机 › 开发环境 › 系统软件包）因此在退出、重开后都还在，只在重建后由主机重装。

Kiri 0.3.0 的这些行为在特权容器里用真 Kiri 核过（`--restart unless-stopped` 与 label 可用、`--rm` 与 `--restart` 同用被拒、手动 stop 的容器在守护进程重启后仍停着、没停过的被拉起、主进程退出后被重启、`image rm` 被停着的容器挡住、`run --rm --name` 撞上停着的同名容器报冲突、`rm -f` 不存在的容器退出 0）；Mac 上的 Kiri 以真机为准。

### 主机用户 root 与卷的交接（dev.31）

Mac 本机的主机用户是 root（owner 12-05）：两个卷都是 Kiri 虚拟机里的命名卷，macOS 上不会留下属 root 的文件；主机里可以直接 `apt` 装系统包；与经 SSH 安装（第一期为 root）的 Linux 主机一致。终端里 `id` 是 `uid=0(root)`，家目录是 `/root`（状态卷的 `home/`）；`IS_SANDBOX=1` 让 Claude Code 在 root 下照常跳过权限确认（服务、Pi Web 和终端继承它，与 Linux 的 root 主机相同）。

dev.31 之前 Mac 的主机用户是镜像的 `node`（1000:1000），老卷里的文件都属 `node`。root 读写它们没有问题，但 root 的 git 拒绝别人的仓库（`detected dubious ownership`），root 的 ssh 拒绝别人的 `~/.ssh/config`（`Bad owner or permissions`）。所以 `start.mjs` 每次新建容器前（下文「容器退出只停不删」：启动保留下来的容器时不做），先用同一镜像起一个一次性容器（`handArgs`：`--network none`、root、两个卷）检查；状态卷目录还不属 `0:0` 时，把卷里 uid 1000 的文件一次性交给 root（`handScript`）。顺序是：先工作区卷，再状态卷的内容，最后才改状态卷目录本身。目录的属主 `0:0` 就是「已完成」标记，所以中途被打断（应用退出、断电）的交接下次启动会整段重做，chown 可以重做。容器引擎的数据（`containers/home`、`containers/lib`，镜像层自带属主）不动；别的 uid 的文件不动。交接拿着 stage 0 的监督锁（`components/supervisor.lock`）做：有主机正在用这对卷时回答 `busy`，什么都不改。这一步与 Linux 安装器换主机用户时的 `hand_station` 同一做法，属过渡代码：第一个正式 v0.3.0 发布、所有跑过更早版本的 Mac 都在 dev.31 或更新的版本上启动过一次之后删除（`start.mjs` 注释同此）。

- 用户看到的：交接期间，启动页第 3 步「启动主机容器」下面显示「正在把本机数据交给新的主机用户 root（只做一次，数据多时要几分钟）…」（`start.mjs` 在 stderr 写一行 `kiri-start hand-volumes`，应用只认这一行）。交接单独有 30 分钟上限；失败（或 `busy`）时不起容器，stderr 写 `kiri-start hand-volumes-failed`，启动页显示「本机数据没能全部交给新的主机用户 root，本机没有启动。点「重试」会接着做完（已交接的不再重做）；仍失败时请退出 Polyforge 后重新打开再试。」。
- 耗时随文件数增长：本机（amd64 服务器，Docker overlay2）实测 10 万个文件约 0.7 秒，100 万个文件约 5.8 秒（dev.31 的 `smoke-exec-user.sh` 量得）；Mac 上 Kiri 虚拟机的磁盘更慢，需要以真机为准。之后每次新建容器只多一次检查容器，启动保留下来的容器不检查。
- 新卷：Docker 在卷还空着时会把镜像里同名目录的属主（`node`）复制到卷上，所以新工作区卷的根目录在主机第一次启动后可能仍属 `node`。这不影响使用：root 照常写，git 只看仓库自己的目录。
- 以后若要把 Mac 的主机用户改回 `node`，卷里 root 的文件要再整体改属主一次；现在没有这段代码。

### 回退到 dev.30 的 Mac 应用

**最简单的恢复：装回 dev.31（或更新）的 Polyforge。** 数据原样，什么都不用做。

在 dev.31 应用里回退不受影响：Bundle 版本弹层的「版本回退」、新镜像没过健康门时回到上一镜像，起容器的仍是 dev.31 的 `start.mjs`，仍是 root；dev.30 的 Bundle 以 root 运行，与经 SSH 安装的 Linux 主机一样。

换装 dev.30 的应用后，本机起不来（「无法启动本机…」），卷不会被改动。原因有两个：dev.30 用 `docker run --rm --name polyforge-kiri-workstation` 新建容器，撞上 dev.31 留下的、停着的同名容器时报名字冲突；即使没有这个容器，dev.30 以 `node` 运行、没有 root 环节，也进不了属 root、`0700` 的状态卷目录。确实要用 dev.30 应用时：

1. 打开一次 dev.30 的 Polyforge（它会启动 Kiri，然后报无法启动本机），再退出。
2. 打开 Mac 的「终端」，粘贴运行下面三条命令。第一条找到应用自带的 docker；第二条删掉停着的本机容器；第三条把卷里属 root 的文件交还 `node`（1000:1000），容器引擎的数据不动，可能要几分钟。

```sh
D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"
"$D" --context kiri rm -f polyforge-kiri-workstation
"$D" --context kiri run --rm --network none --user 0:0 --entrypoint /bin/sh \
  --mount type=volume,src=polyforge-kiri-state,dst=/s --mount type=volume,src=polyforge-kiri-workspace,dst=/w \
  "$("$D" --context kiri image ls --no-trunc --filter label=ai.silgrid.polyforge.base=1 --format '{{.ID}}' | head -n 1)" \
  -c 'find /w /s -xdev \( -path /s/containers/home -o -path /s/containers/lib \) -prune -o -uid 0 -exec chown -h 1000:1000 {} +'
```

3. 再打开 dev.30 的 Polyforge。

之后再装回 dev.31，第一次启动会把卷重新交给 root（上一节）。

### 健康门

`/api/web-auth` 在 300 秒内返回预期的未登录状态即为健康。启动器每 5 秒在容器里运行一次 stage 0 的 `status`（`docker exec … /opt/polyforge/bootstrap/bootloader status`，[契约 §I1.18.1](../boot/CONTRACT.md#i1181-status)）：

- `state` 为 `trial`（Bundle 正在试运行，例如 legacy 卷的候选事务）或 `installing`（空卷首启正在下载频道 Bundle）时，即使 web-auth 已就绪也继续等，期限顺延到最后一次看到 `trial` 之后 300 秒，但从容器启动算起总共不超过 2000 秒；
- 没有 stage 0 的镜像（dev.22–25 的种子）`status` 没有回答，只看 web-auth；
- `status` 没有回答且容器已不在运行（例如 stage 0 以 4 `image-invalid` 退出）时立即判失败。

### host-image.json 与镜像回退

`host-image.json`（0600，临时文件 → fsync → rename → fsync 目录）记录哪个镜像在用这对卷：

```json
{"schema":1,"current":"sha256:…","previous":"sha256:…","trial":null,"rejected":null}
```

| 键 | 含义 |
|---|---|
| `current` | 最近一次通过健康门的镜像 ID，或 `null` |
| `previous` | 它之前的镜像 ID，或 `null` |
| `trial` | `null`，或 `{"image","bundleBefore","startedAt"}`：正在试的镜像、它运行前卷上的 `selection.current`（R 或 `null`）、开始时间 |
| `rejected` | 最近一次试运行失败的镜像 ID，或 `null` |

文件缺失或读不懂时按没有记录处理：`current` 取 Kiri 里还在的、已知的旧种子镜像中最新的一个（`start.mjs` 的 `legacyImages`，dev.5–dev.25 的 arm64 种子 ID，过渡代码，老服务器退役时删除），即从 dev.22–25 换到 M 应用时旧镜像成为 previous。

| 情形 | 动作 | `image` |
|---|---|---|
| 应用的镜像 = `current` | （缺了就载入）运行，过健康门；失败就停掉容器并报错，不换镜像 | `current` |
| 应用的镜像 = `rejected`，`current` 还在 | 直接运行 `current`，不载入、不再试新镜像（换一个带别的镜像的应用后才会再试） | `held` |
| 其他（新镜像） | 载入；用新镜像在一次性容器里读 `status` 得到 `bundleBefore`，写 `trial`；运行新镜像并过健康门 | — |
| 　通过 | 写 `{current: 新, previous: 旧 current, trial: null, rejected: null}` | 有旧 current 为 `upgraded`，否则 `installed` |
| 　失败，有旧 current | 停掉新容器；新镜像再读一次 `status`，卷没有被别的容器占用（`live: false`）且 `selection.current ≠ bundleBefore`（试运行期间提交了别的 release，例如 legacy 卷的候选）时，离线 revert；写 `{current: 旧, trial: null, rejected: 新}`；运行旧镜像并过同样的健康门 | `reverted` |
| 　旧镜像也失败 | 停掉容器，报 `recovery-required` | （失败） |
| 　失败，没有旧镜像 | 停掉容器并报错，`trial` 保留，下次启动重试 | （失败） |
| 应用在试运行中途退出或崩溃 | 下次启动看到同一镜像的 `trial`，沿用记下的 `bundleBefore` 重做 | — |

离线命令都用新镜像、只挂状态卷、不联网：

```sh
docker --context kiri run --rm --network none --init --user 0:0 --platform linux/arm64 --pull never \
  --mount type=volume,src=polyforge-kiri-state,dst=/var/lib/polyforge/station \
  --env PF_STATION_USER=0:0 --entrypoint /opt/polyforge/bootstrap/enter-station.sh IMAGE_ID \
  /opt/polyforge/bootstrap/bootloader revert --expect-current C1 --to C0
```

revert 的结果按 [契约 §I1.18.3](../boot/CONTRACT.md#i1183-revert---expect-current-uuid---to-uuid) 的退出码与 `status` 判定（0 `reverted`、3 `refused`、5 `failed`）；不是 `reverted` 时 stderr 记一行 `kiri-start revert-<结果>`，照样起旧镜像（老启动器能直接读 selection；M 的 Bundle 也能在老镜像上跑）。

镜像回收：每次成功启动后，删除不在 {`current`, `previous`, 应用自己的镜像} 里的镜像，范围只有带 label `ai.silgrid.polyforge.base=1` 的镜像和上面的已知旧种子 ID；按完整 ID 删除，不加 `--force`（容器还在用的镜像删不掉，下次再试），失败不影响启动。

## 在访达中查看与导出数据

两个卷都在 Kiri 的虚拟磁盘里（`~/Library/Application Support/Kiri/vm/data.img`），不在 Mac 的文件夹中。Mac 应用（`client/src/main/local-data.ts`）提供两项能力：

- 只读查看：Kiri 守护进程启动时把运行中容器的文件以只读 NFS 挂到 `~/Kiri/<容器名>/`（设置 `KIRI_NO_FINDER=1` 时不挂）。应用打开 `~/Kiri/polyforge-kiri-workstation/workspace[/<工作空间>]`；容器没在运行或挂载关着时打不开。
- 导出：选一个文件夹，生成 `polyforge-backup-<UTC 时间>.tar.gz`（0600），顶层是 `state/` 和 `workspace/`。导出期间本机容器 `docker pause`，同一镜像的一次性辅助容器（`--network none`，root，两个卷只读）经 `--mount type=bind` 写入该文件夹，先写临时名，校验 gzip 后改名，最后 `unpause`。文件夹须在个人文件夹或 `/Volumes` 下，路径不能含逗号、双引号或换行。**备份含 AIHub Token、模型密钥和登录凭据，按密码保管。** 内置 AIHub 的数据（`state/aihub/data`）和隔离区（`state/aihub/quarantine`）随状态卷导出；`state/aihub/snapshots` 不导出（tar `--anchored --exclude`，工作区里同名路径照常导出），它们只是主机升级用的本地保险。对外访问的 tailscaled 状态 `state/tailscale/state`（这台主机在 tailnet 里的节点身份）同样不导出，以免导入后两台机器共用一个身份；导入后对外访问显示「需要重新登录」，重新登录即可。容器引擎的目录 `state/containers`（下载的引擎、开关、镜像层、容器与卷，属 root，可能很大）也不导出：导入后容器引擎是关的，打开时重新下载引擎；容器卷里的数据不在备份里。容器处于 pause 时，数据库和它的 WAL 冻结在同一时刻，副本是崩溃一致的，打开时自动恢复；`cli.toml` 里的密钥与数据库同卷同时复制，恢复后仍然配对。

恢复（手工，在 Mac 终端执行）。`B` 是导出的文件，`IMG` 在应用运行时取：

```sh
D="$HOME/Library/Application Support/polyforge-client/kiri-runtime/Kiri.app/Contents/Resources/bin/docker"
B="$HOME/Documents/polyforge-backup-20261201T074512Z.tar.gz"
IMG=$("$D" --context kiri container inspect polyforge-kiri-workstation --format '{{.Image}}')
```

1. 设目标卷名 `S=polyforge-kiri-state W=polyforge-kiri-workspace`（本机的两个卷）。只想核对备份内容时，用两个不存在的新名字（例如 `S=polyforge-restore-state W=polyforge-restore-workspace`），并跳过第 3 步。
2. 退出 Polyforge（容器停止，卷保留），再确认归档可读：`tar -tzf "$B" > /dev/null`。
3. 删除停着的本机容器和要替换的两个旧卷（会丢掉其中的现有数据；需要时先导出一份）：`"$D" --context kiri rm -f polyforge-kiri-workstation`，再 `"$D" --context kiri volume rm "$S" "$W"`。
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

Kiri VM 的 CPU 和内存上限由 Mac 应用（`client/src/main/local-resources.ts`）用环境变量交给自带的 Kiri：本机启动时 `kiri engine start` 带上 `KIRI_CPUS`、`KIRI_MEMORY_MIB`，它新起的守护进程继承这两个变量，优先于 Kiri 自己的设置（`~/.kiri/vm.json`，应用不改它）。默认取这台 Mac 的 70%（核数向下取整、至少 1；内存向下取整，单位 MiB）。在「设置 › 主机 › 此主机」里改过的值（两项都留空即默认）存在 `~/Library/Application Support/polyforge-client/local-resources.json`（0600）。允许范围：CPU 1 到核数；内存 2048 MiB 到总内存的 90%，因为 Kiri 对 `KIRI_MEMORY_MIB` 原样使用、不做夹取。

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

Mac 的「主机 → 检查主机更新…」（`⌘⇧U`）通过容器内的 `bootloader` 查询和更新版本：stage 0 把 `check`、`upgrade` 转给当前 release 的 stage 1。下载、校验、试运行、提交与回滚由两级启动器完成，见 [两级启动器契约](../boot/CONTRACT.md) 与 [Bundle 打包](../bundle/README.md)。镜像换回上一个由本目录的启动器负责（上文「host-image.json 与镜像回退」）。

```sh
docker --context kiri exec polyforge-kiri-workstation /opt/polyforge/bootstrap/bootloader check
docker --context kiri exec polyforge-kiri-workstation /opt/polyforge/bootstrap/bootloader upgrade 0.3.0-dev.27
docker --context kiri exec polyforge-kiri-workstation /opt/polyforge/bootstrap/bootloader status
```

## Linux fixture 验证

```sh
node --test workstation/kiri/start.test.mjs workstation/kiri/export-base.test.mjs workstation/kiri/engine-gate.test.mjs workstation/kiri/enter-station.test.mjs
node --test workstation/boot/*.test.mjs workstation/launcher/test/*.test.mjs
SMOKE_UPGRADE=0.3.0-dev.27 workstation/kiri/smoke-exec-user.sh polyforge-host:0.3.0-dev.26-amd64
SMOKE_OUT=/abs/out workstation/kiri/smoke-root-harness.sh polyforge-base:0.3.0-dev.29
```

`enter-station.test.mjs` 核对镜像默认用户是 `node`、安装器的 override 与 `start.mjs` 以 root 加 `PF_STATION_USER=0:0` 启动（`start.mjs` 另带 `--privileged`、`0:0`），`PF_STATION_USER` 不是 `0:0` 时入口拒绝，以及没有 `PF_STATION_USER`（或不是 root 启动）时入口原样、原进程运行命令。以 root 运行时，`launcher/test/two-stage.test.mjs` 核对 `bootloader` 不论 `PF_STATION_USER` 是什么都留在 root、经真 stage 0 的 `run-pf` 也是 root（非 root 时跳过）。`smoke-exec-user.sh` 在本机 Docker 上按 `start.mjs` 的方式（`--init`、`--privileged --user 0:0`、`PF_STATION_USER=0:0`、`IS_SANDBOX=1`、`HOME=/root`、两个命名卷、状态卷的 `home/` 绑到 `/root`、回环端口；交接、建 `home/` 与离线 `status` 的参数直接取自 `start.mjs` 的 `handArgs`、`homeArgs`、`offlineArgs`，换成本机镜像的平台和冒烟自己的卷名）运行镜像：先交接卷、建 `home/`，再核对 stage 0、stage 1 与普通 `docker exec` 都是 root、stage 1 带 `IS_SANDBOX=1`、`HOME` 和 root 的 passwd 家目录都是 `/root` 且与状态卷的 `home/` 是同一个目录（`/etc/passwd` 只改了 root 这一行），启动门以 root 监听（套接字 `0:0`、`0600`），`pf`、git、ssh 可用，迁移泵的 `docker exec -i --user 0:0` 能写进 root 的 0700 目录，`bootloader check`（设 `SMOKE_UPGRADE` 时再 `upgrade`）可用，停机后离线 `status` 有回答，卷里（引擎数据之外）没有 uid 1000 的文件，再起一个新容器时 `~` 里写过的文件和 `~/.ssh/config` 都还在。资源名用 `SMOKE_NAME` 前缀，结束后删除。

`smoke-root-harness.sh` 是 root 主机安装 Harness 的真容器端到端（polyforge#286 dev.31 b16②）：按 Linux 安装器给 root 主机用户的方式运行镜像（root、`PF_STATION_USER=0:0`、`IS_SANDBOX=1`，经 `enter-station.sh` 与 `--init`，状态目录与工作空间是 root 自己的绑定目录），断网；容器里本树的 service 从源码运行（挂载方式同 `base/test-in-image.sh`，需先在仓库根 `npm ci`），另起一个只在容器 127.0.0.1 上的 https npm 源（证书由脚本用 openssl 现做，只有 station 信任），源里两个包是 service 自带的假 Pi 与假 Claude（`service/adapters/fixtures/`；假 Claude 外面套了 Claude Code 的 root 检查：root 下无 `IS_SANDBOX=1` 用 bypassPermissions 即退出 1），不调用任何模型。`smoke-root-harness.mjs` 经页面同样的路由登录、选自定义 npm 源、安装 Pi 与 Claude Code，核对两者就绪且版本对、`~/.local/bin/<id>` 是 root 的链接指向 `~/.local/lib/node_modules`、源被问到包信息与主包、官方源不可达时按所选源校验并写进日志，再各起一个原生会话发一条消息，核对历史里有这条消息（Claude 还有回复）且会话正常结束。容器名用 `SMOKE_NAME`（默认 `polyforge-root-harness-<pid>`），结束后删除；`SMOKE_OUT` 保留 `checks.json`、station 日志与源的请求记录，不设则随工作目录删除；工作目录在 `TMPDIR` 下，`TMPDIR` 必须是 Docker 守护进程看得到的目录。

`compat-probe.sh`（[在主机里用容器：和 Docker 的差异](../README.md#在主机里用容器和-docker-的差异)）由 `compat-probe.test.mjs` 用假的 docker、ps、unshare、python3 测：Kiri 和 Docker 两种回答下每条的 same/differs/untested、只建以前缀命名的资源且退出时按名字删掉（某条探不了时也删）、用法错误退出 2。监督锁（0600）、`HOME` 以 0700 创建、调用方 umask 077 时子进程仍是 022、同一状态卷上第二个容器停在锁上、以 `pf` 调用时就是 `run-pf`，都在 stage 0 自己的测试里（`boot/bootloader.test.mjs`）。Harness 配置的一次性迁移已移到 stage 1（`launcher/legacy-home.mjs`，测试在 `launcher/test/units.test.mjs`）。stage 0 的测试（`boot/bootloader.test.mjs`、断电矩阵 `boot/bootloader.powerloss.test.mjs`）与 stage 1 的测试（含内置 AIHub 与 tailscaled 的端到端、经真 stage 0 的两级用例；要以 root 运行，用 `unshare --net --mount` 和 `ip`，不以 root 运行时这些用例失败而不跳过）见 [二级启动器：测试](../launcher/README.md#测试)。`start.test.mjs` 以 shell shim 拦截 Docker CLI（`fixtures/docker.mjs` 的有状态模式：Kiri 的镜像表、容器、容器内与一次性容器里 stage 0 的回答），使用 zstd 合成归档和回环 HTTP fixture（在私有网络命名空间里运行）。覆盖清单与归档校验（SHA-256、大小、解压大小、非 zstd）、已载入就跳过、按 ID 载入后核对、`host-image.json` 各情形（首次、同一镜像、旧卷取已知旧种子、升级、试运行顺延与 2000 秒上限、失败回退与离线 revert 的 argv 和各退出码、`held`、旧镜像也失败、无旧镜像、容器立即退出、`docker run` 失败、卷被占用、试运行中被杀后重做）、只回收带 label 与已知旧 ID 的镜像、owner 与内置 AIHub 默认值只经 Docker CLI 环境进入 `docker run`、固定 context、回环映射与失败清理、CLI 退出码；dev.31 起还有卷的交接（每次新建前检查、只交接一次并在 stderr 说一行、失败时不起容器且下次接着做；`handScript` 在真文件上以 root 跑：先工作区、状态目录最后、在标记前被杀后下次收敛、主机持锁时 `busy`、引擎数据与别的 uid 不动，非 root 时跳过）和容器的保留（退出后同配置 `container start`、在跑的接管、起不来或门没过就 stop 加 rm、配置变了就换；在跑时接管写 `kiri-start adopt`、换掉写 `kiri-start replace-running`，停着的不写）。`export-base.test.mjs` 用假 docker、本机 `tar` 和 `zstd`，核对存档正是 inspect 得到的 ID（别的镜像的、没有 `index.json` 的、`index.json` 有两个 manifest 的、不存在的都拒绝，从不经引擎 save）、label 与平台检查、`base.json` 被 start.mjs 接受、失败时不留输出、退出码。

Apple Silicon 真机还需核对：Kiri 的 `load --input`（zstd 解出的 tar）、`image inspect`/`image ls --no-trunc --filter label=…` 的输出、`run` 的 `--label`/`--entrypoint`/`--network none` 与 `container stop --time 90`、`--rm` 删除的时机、实际回环转发范围、卷可写性和重启后的数据保留；第二次启动不再 load（启动到页面就绪的耗时）；`host-image.json` 的 `current`/`previous`；人为让新镜像健康失败后自动回到上一镜像。
