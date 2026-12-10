# 基础镜像 B

分发方案 v2 §6 的基础镜像：Ubuntu 24.04 + Polyforge 私有 Node 24 + python3 + git + ssh + curl + build-essential（gcc、g++、make）+ mise + govulncheck。B 只含运行环境和用户布局，**不含** pf、Bundle 种子、stage 0、`channel.json`；这些由主机镜像 `../Containerfile` 叠在 B 上（见「上层」）。迁移版 M（dev.26）起主机镜像就是 B 加上层；dev.25 及以前的 `workstation/Containerfile`（node 官方镜像 + 服务 + Web 构建）已删除。

| 文件 | 作用 |
|---|---|
| `Containerfile` | 构建 B。上下文是 `apps/`，`Containerfile.dockerignore` 只放行 `selfcheck.sh` |
| `native-smoke.mjs` | `test-in-image.sh --host` 的原生冒烟门禁，在镜像里由 stage 0 的 Node 运行（测试：`../native-smoke.test.mjs`） |
| `selfcheck.sh` | B 的自检。构建的最后一步以 root、`--network=none`、`--build` 运行；`test-in-image.sh` 在容器里以 node 和 root 再跑一次 |
| `test-in-image.sh` | 在镜像里跑便宜的运行时检查。`--base`（B）：自检、`enter-station.sh` 换用户、mise 目录。`--host`（无种子主机镜像）：label（含 stage0）、`base.json`、`channel.json` 的 `keyId`、无种子、`bundle.mjs self-check`、离线 `status`、断网首启 backoff、本地测试频道（`test-channel.mjs`）首启到 READY、原生冒烟（`native-smoke.mjs`：`--bundle DIR` 给出的 Bundle 组件 ZIP 里的全部 `.node` 逐个 `require`，`git --version`、`ssh -V`、`node -e`）。总是（QEMU 下除外，只跑上面的门禁）：adapter 导入、python3 的用户（终端 pty helper、受限 worker）、Harness 的 npm 查找，以及以 `node` 身份跑的 stage 0（bootloader、断电矩阵、向量）、stage 1（`launcher/test/`）、boot/enter-station 测试；`--full` 跑整套 service 测试 |

## 构建与检查

```sh
cd apps
docker buildx build --platform linux/amd64 --load -f workstation/kiri/base/Containerfile -t polyforge-base:dev-amd64 .
docker buildx build --platform linux/arm64 --load -f workstation/kiri/base/Containerfile -t polyforge-base:dev-arm64 .
workstation/kiri/base/test-in-image.sh polyforge-base:dev-amd64 --base          # 加 --full 跑整套 service 测试
workstation/kiri/base/test-in-image.sh polyforge-host:dev-amd64 --host          # 主机镜像（../Containerfile）
workstation/kiri/base/test-in-image.sh polyforge-classic-image --full           # 不带选项：对照旧镜像
```

镜像内的 service 测试从源码加载 TS workspace 包（`@polyforge/*`）：`test-in-image.sh` 把仓库根的 `packages/`、`node_modules/` 和 `workflows/` 只读挂进容器，跑之前先在仓库根 `npm ci`。

构建要联网（拉 ubuntu、apt、三个下载、Go 模块代理）；自检那一步不联网。govulncheck 在构建机本架构的一次性阶段里交叉编译（`FROM --platform=$BUILDPLATFORM`），arm64 的 B 也不在 QEMU 里编译 Go。arm64 在 x86 机器上靠 QEMU binfmt；QEMU 下 `test-in-image.sh` 只跑门禁、不跑镜像内测试组（`/proc`、计时、Landlock 与真机不同，结果不作数），arm64 的测试组以真机（Mac）为准。

主机镜像要按 digest 引用 B：用 buildx 的 `docker-container` builder 时，B 构建再加一个 `--output type=oci,dest=<目录>,tar=false`，主机镜像用 `--build-context base=oci-layout://<目录>@<digest>`（见 [../README.md「构建」](../README.md#构建)）。

## 内容

| 项 | 位置 | 说明 |
|---|---|---|
| `ubuntu:24.04` | 按 index digest 钉住 | 自带 bash、util-linux（`flock`、`setpriv`）、bsdutils（`script`）、tar、gzip、mawk、findutils |
| apt（`--no-install-recommends`） | `build-essential ca-certificates curl git libatomic1 openssh-client python3 unzip` | `build-essential`（level 4，owner 2026-12-05）：gcc、g++（13）、make、libc6-dev 与 dpkg-dev，项目的检查或原生模块要编译 C/C++ 时用（项目的 doctor 要 gcc、make；带 C 扩展的 pip 包、cgo、Rust 的链接器 `cc`），不装它的 recommends。git 带 perl。`curl`（level 3，owner 2026-12-04）：终端与 agent 的 shell 里发 HTTP 请求用，链接 OpenSSL 的 `libcurl4t64`（git 用的是另一份 `libcurl3t64-gnutls`）。`libatomic1`：用户经 mise 装的 Node 26 及以后版本链接 `libatomic.so.1`，ubuntu:24.04 默认没有（dev.26 ENV 路发现）。用到其余包的代码见下表 |
| 私有 Node 24.22.2 | `/opt/polyforge/node` | nodejs.org 官方 tarball，sha256 钉住。删 `include/`、`share/`、corepack（也就没有 yarn）、CHANGELOG/README，留 LICENSE 和完整 npm。`/usr/local/bin/{node,npm,npx}` 是指向它的 root 符号链接 |
| npm 全局配置 | `/opt/polyforge/node/etc/npmrc` = `prefix=${HOME}/.local` | npm 读 `$PREFIX/etc/npmrc`，PREFIX 是私有 Node 目录，不再是 `/usr/local` |
| mise 2026.12.0 | `/usr/local/bin/mise` | 官方 `linux-<arch>-musl` 单文件，sha256 钉住，构建时 strip（182→138 MiB）。`/usr/local/lib/mise/.disable-self-update` 让 `mise self-update` 直接拒绝：mise 只随新 B 更新 |
| govulncheck v1.10.0 | `/usr/local/bin/govulncheck` | 依赖审计门的 Go 扫描器（`docs/contributing.md`「Dependency-audit gate」）。一次性阶段用钉住的 Go（官方 tarball，sha256 钉住）`go install golang.org/x/vuln/cmd/govulncheck@v1.10.0`（`CGO_ENABLED=0 -trimpath -ldflags=-s -w`；模块经 proxy.golang.org 下载、go 命令按 sum.golang.org 校验），只拷二进制（amd64 10.4 MB），B 里没有 Go。审计门还要 `go` 命令，项目经 mise 装 |
| 用户 | `node` 1000:1000，shell `/bin/bash`，passwd 家目录 = `HOME` | 与 `node:24.22.2-bookworm-slim` + dev.25 运行时镜像相同。Ubuntu 自带的 uid 1000 `ubuntu` 用户和 `/home/ubuntu` 已删除 |
| 目录 | `/var/lib/polyforge/station`（0700）、`HOME`（0700）、`/workspace`（0750），均属 node | 同现在 |
| label | `ai.silgrid.polyforge.base=1`、`…base.level=4`、`…base.node`、`…base.mise`、`…base.govulncheck` | level 对应 Bundle 清单的 `requires.base`（O4，M = 1；dev.27 = 2：构建时 `apt-get upgrade` 带上 updates/security 源；dev.29 = 3：加 curl 与 govulncheck；dev.31 = 4：加 build-essential；Bundle 仍声明 `requires.base` 1） |

### 环境变量

| 变量 | 值 | 原因 |
|---|---|---|
| `PF_STATION_STATE`、`PF_STATION_WORKSPACE`、`HOME`、`PATH`、`DISABLE_AUTOUPDATER` | 与 dev.25 运行时镜像相同 | HOME 在状态卷上；PATH 末尾是 `$HOME/.local/bin`（Harness、gh） |
| `MISE_CONFIG_DIR` | `$HOME/.config/mise` | 全局配置 `config.toml`。必须显式写：上层设了 `XDG_CONFIG_HOME=<state>/polyforge-config`（`../Containerfile`），mise 默认会跟着它走 |
| `MISE_DATA_DIR` | `$HOME/.local/share/mise` | 装好的工具和 shims（`…/shims`）。在状态卷上，换镜像不丢 |
| `MISE_CACHE_DIR` | `$HOME/.cache/mise` | 下载缓存 |
| `MISE_STATE_DIR` | `$HOME/.local/state/mise` | trust 记录、历史 |
| `MISE_DISABLE_UPDATE_WARNING` | `1` | 用户没法自己升级 mise，「有新版本」提示没有意义 |

四个目录变量写的是字面路径（`HOME` 固定为 `/var/lib/polyforge/station/home`，自检核对）。主机长期运行时 `HOME` 被启动参数改成 `/root`，那里绑定的正是这个目录（polyforge#321，见[主机用户](../../README.md#主机用户)），所以这些字面路径照样指向 `~` 下：镜像不用改。镜像 PATH **不**含 mise shims：启动器、station、pf 不进 shims（方案 §7.1），shims 由 station 只拼进用户终端、会话 agent 的 PATH，以及交给执行引擎的环境：未设 `[daemon] command_path` 时，工作流步骤和 station 为步骤跑的 git/gh 也走这份 PATH，步骤还继承四个 `MISE_*_DIR` 和 `MISE_TRUSTED_CONFIG_PATHS`。

不再有的变量：`NODE_VERSION`、`YARN_VERSION`（node 官方镜像的）。不再有的文件：`/usr/local/bin/{corepack,yarn,yarnpkg,nodejs,docker-entrypoint.sh}`、`/opt/yarn-*`。

### 镜像里的命令与用到它们的代码

| 命令 | 用处 |
|---|---|
| `/usr/bin/python3`（3.12，完整包：ctypes、pty、zipfile） | 终端 pty helper `service/workspace-shell.ts:21,27`；受限文件 worker `service/adapters/workspace-worker.py:3,20`（调用点 `adapters/pi-restricted.ts:26`、`adapters/claude-restricted.ts:20`、`adapters/pi-restricted-extension.mjs:33`、`adapters/claude-workspace-mcp.mjs:48`）；stage 1 的 ZIP 解压 `launcher/release.mjs:146` |
| `unzip` | `launcher/release.mjs:147` 与 stage 0 首启安装（`unzip -tq` 复核） |
| `/usr/local/bin/npm`（root 所有、整条路径不可被他人写） | `service/harnesses.ts:296`（查找）、`:266-275`（root 所有检查） |
| `/bin/bash` | `service/workspace-shell.ts:22,93`；`kiri/boot-station.sh:1`、`kiri/enter-station.sh:1` |
| `flock` | `kiri/boot-station.sh:21`；stage 0 的锁探测与离线 revert |
| `/usr/bin/setpriv` | `kiri/enter-station.sh:109`、`boot/bootloader.mjs:912` |
| `/usr/bin/script` | `service/claude-account.ts:181` |
| `git`、`ssh` | `service/github.ts:273`；git over ssh |
| `tar`（+gzip） | `service/github.ts:469`（gh 安装） |
| `du` | `launcher/supervise.mjs:429` |
| `gcc`、`g++`、`cc`、`c++`、`make` | 产品自己不用；给终端、agent 与工单步骤里的项目用（level 4） |
| `awk`、`getent`、`find`、`chown` | `kiri/enter-station.sh:88-107` |
| `/bin/sh` | `service/pi-extensions/bg-tasks/supervisor.ts:100` |

## 自检（`selfcheck.sh`）

任何一项不满足就以 `selfcheck: FAIL …` 退出 1，并逐行打印测得的版本：

- Ubuntu 24.04、`uname -m` 与目标架构一致；
- 环境变量（上表）；没有 `PI_CODING_AGENT_DIR`、`CLAUDE_CONFIG_DIR`、`NODE_VERSION`、`YARN_VERSION`、`NODE_OPTIONS`、`NPM_CONFIG_PREFIX`；
- passwd/group 条目、无 `ubuntu` 用户、三个目录的属主和权限；`--build` 时 `HOME`、`/tmp`、`/var/tmp` 必须为空（命名卷第一次挂载时会把镜像里的 HOME 复制进卷）；
- `node --version` = 钉住的版本；三个符号链接；corepack、yarn、`include/`、`share/` 不存在；PATH 上没有 corepack、yarn、nodejs、pf、pi、claude；
- npm：版本、真实路径到 `/` 的每一级都是 root 所有且不可被组和他人写（与 `harnesses.ts:266-275` 同一规则）、全局前缀 = `$HOME/.local`；
- python3 是 3.12，`-I -S` 下导入 worker 和 helper 用到的全部标准库模块（含 ctypes、pty、zipfile、termios、selectors）；
- git、ssh、unzip、curl、flock、setpriv、script 等命令存在；`curl --version` 支持 https；CA 证书包存在；`libatomic.so.1` 存在；
- gcc、g++、cc、c++、make 存在；在临时目录里由 make 用 `cc` 和 `c++` 各编译、链接一个 C 和一个 C++ 程序并运行（不留文件）；
- mise：root 所有 0755、`--version` = 钉住的版本、self-update 已禁用；
- govulncheck：root 所有 0755、`-version` 报 `Scanner: govulncheck@<钉住的版本>`（断网时不报数据库日期，不算失败）；PATH 上没有 `go`、`gofmt`，没有 `/usr/local/go`；
- root 下：setuid/setgid 文件正好是 ubuntu:24.04 自带的 12 个加 openssh-client 的 `ssh-keysign`、`ssh-agent`（与现在的镜像相同，多一个就失败）；`/tmp`、`/var/tmp` 之外没有全局可写的文件或目录。

npm、mise 和 govulncheck 在自检里用临时 HOME、临时 TMPDIR 运行，镜像里不留任何状态（npm 会在 `os.tmpdir()` 下开 Node 的编译缓存；govulncheck 用临时配置目录里的 telemetry `mode` 文件关掉 golang.org/x/telemetry，它就既不写计数文件也不起旁路子进程）。

## 上层（`../Containerfile`）

主机镜像在 B 之上只加两层（构建命令与输入见 [../README.md「构建」](../README.md#构建)）：

1. 一条 `COPY`：整个 `/opt/polyforge/bootstrap/`，在不进最终镜像的 `bootstrap` 阶段拼好——stage 0（`boot/bootloader.mjs` → `bundle.mjs`）、`boot-station.sh`、`enter-station.sh`、`segfetch.mjs`、`release-order.mjs`（与共享排序源逐字节一致）、新格式 `channel.json`、`base.json`（stage0 2）。stage 0 第 2 版（dev.27）起不带种子 Bundle：空卷首启时 stage 0 从频道下载并验签最新 Bundle（`../../boot/CONTRACT.md` 附录 B）；dev.26 的 `seed/` 与 dev.25 的 runtime/web-build 阶段都已删除。
2. 一条 `RUN --network=none` 自检（只建 `/usr/local/bin/pf` 链接，40 字节）：`channel.json` 的 `keyId`（默认 dev key）、没有 pf 与种子、`bundle.mjs self-check`（stage0 2、seed null）等，清单见 `../README.md`。B 已经保证的（flock/setpriv/ssh、npm 前缀 `/opt/polyforge/node/etc/npmrc`、HOME 与 PATH）不再重复。

`ENV` 只加 `NODE_ENV=production`、`XDG_CONFIG_HOME`、`POLYFORGE_DATA_DIR`；`USER node`、`ENTRYPOINT ["/opt/polyforge/bootstrap/enter-station.sh"]`、`CMD ["/opt/polyforge/bootstrap/boot-station.sh"]`。不设 `WORKDIR`。label 全部继承自 B（`ai.silgrid.polyforge.base=1`、`…base.level/node/mise`），另加 `org.opencontainers.image.revision`。

level 4（dev.31 BASEDEV 实测，amd64，对照 dev.30 主机镜像里的 L3）：apt 层由 131.3 MB 增到 377.6 MB（+246.2 MB），`zstd -19` 由 29.3 MB 增到 96.4 MB（+67.1 MB）；`build-essential` 带进 49 个包，安装大小 240.3 MiB，最大的是 gcc-13（61 MB）、g++-13（34 MB）、cpp-13（31 MB）、libstdc++-13-dev（22 MB）。arm64 未实测，同一组包，估计相近。

level 3（dev.29 BASETOOLS 实测，amd64，同一天构建的 L2 对照）：B 的 `docker save` / `zstd -19` 由 473.5 / 117.6 MiB 增到 484.5 / 121.3 MiB（+11.1 / +3.7 MiB）：apt 层 +1.2 MB（curl 及其库），govulncheck 一层 10.4 MB。

实测（dev.26 MIMG，一次性测试密钥签的 Bundle，dev.25 pf）：上层 COPY amd64 40.9 MB / arm64 39.0 MB；主机镜像 `docker save` tar / `zstd -19` 为 amd64 508.7 / 132.7 MiB、arm64 528.2 / 135.2 MiB（B 为 469.3 / 116.6、490.6 / 120.1 MiB）。

## 升级钉值

所有钉值都是 `Containerfile` 顶部的 `ARG` 默认值，自检的期望版本从同一组 ARG 传入，镜像 label 也来自它们。

| 钉值 | 怎么取新值 |
|---|---|
| `UBUNTU` | `docker buildx imagetools inspect ubuntu:24.04` 的 index `Digest` |
| `PF_NODE_VERSION`、`NODE_SHA256_{AMD64,ARM64}` | `https://nodejs.org/dist/v<ver>/SHASUMS256.txt` 中 `node-v<ver>-linux-{x64,arm64}.tar.xz` 两行。保持 Node 24（`service/package.json` 的 engines） |
| `PF_MISE_VERSION`、`MISE_SHA256_{AMD64,ARM64}` | GitHub API `repos/jdx/mise/releases/tags/v<ver>` 里资产 `mise-v<ver>-linux-{x64,arm64}-musl` 的 `digest`（裸二进制，不是 tar 包） |
| `PF_GOVULNCHECK_VERSION` | `https://proxy.golang.org/golang.org/x/vuln/@latest` 的 `Version`。仓库里其余写版本的地方（`pf doctor` 的安装提示、`audit-deps`、`docs/install.md`、skill、`.polyforge/Dockerfile.verify`、CI）一起改，`test/govulncheck_pin_test.go` 核对它们相同 |
| `PF_GO_VERSION`、`GO_SHA256_{AMD64,ARM64}` | `https://go.dev/dl/?mode=json` 中 `go<ver>.linux-{amd64,arm64}.tar.gz` 的 `sha256`。不低于 `proxy.golang.org/golang.org/x/vuln/@v/<govulncheck 版本>.mod` 的 `go` 行；取 go.mod `toolchain` 同一补丁版（只编译 govulncheck，不进 B） |
| `PF_BASE_LEVEL` | B 的能力变化（加减命令、换 Node 等）时加一，`tools/release/lib/common.sh` 的 `BASE_LEVEL` 与 `../Containerfile` 的默认值一起改：R 按 level 归档 B（`ARTIFACTS/base/L<level>/`），源码变了而 level 不变会在 base 步骤停下；level 高于主机现有镜像时，主机的「镜像版本」提示更新（`service/host-image.ts` 的 `base-level`）。Bundle 用 `requires.base` 声明它需要的最低 level |

BuildKit 的 `ADD --checksum` 在下载时核对 sha256，不符直接失败。改完后两种架构各构建一次，再跑 `test-in-image.sh … --base`。若 Ubuntu 的 setuid 集合变了，自检会列出差异，确认后更新 `selfcheck.sh` 里的清单。apt 包版本不钉（跟随构建当天的 Ubuntu 源，安全更新随之进入）。
