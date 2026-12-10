# 基础镜像 B

主机镜像的下层：Ubuntu 24.04 + `ca-certificates` + 用户与状态目录，**没有**产品的任何解释器或工具。stage 0（Go 静态程序 `bootloader`）与 `channel.json` 由主机镜像 `../Containerfile` 叠在 B 上（见「上层」）；Node 随每个 Bundle 分发（`runtime` 组件，只给 stage 1、station 和 pf 按 release 内路径用，不在 PATH 上）；git、python3、build-essential 等由 station 起来后在后台按默认系统软件包列表装（`../../service/system-packages.ts` 的 `defaultAptPackages`，见 service README「系统软件包」）；Harness 用的 Node 是用户自己的（`~/.local`，设置 › Harness 的「安装 Node.js」）。所以 B 只随 Ubuntu 变。

| 文件 | 作用 |
|---|---|
| `Containerfile` | 构建 B。上下文是 `apps/`，`Containerfile.dockerignore` 只放行 `selfcheck.sh` |
| `native-smoke.mjs` | `test-in-image.sh --host` 的原生冒烟门禁，在镜像里由 Bundle 自己的 Node 运行（测试：`../native-smoke.test.mjs`） |
| `selfcheck.sh` | B 的自检。构建的最后一步以 root、`--network=none`、`--build` 运行；`test-in-image.sh` 在容器里以 node 和 root 再跑一次 |
| `test-channel.mjs` | `test-in-image.sh` 的本地测试频道（造与供一个假 stage 1 的 Bundle） |
| `test-in-image.sh` | 在镜像里跑便宜的运行时检查。镜像里没有 Node：要跑 Node 的检查用 `--bundle DIR` 给出的 Bundle 的 Node（解开 `runtime` 组件），本机架构且不给 `--bundle` 时用本机的 node，只读挂到 `/opt/pf-test-node`。`--base`（B）：自检、`enter-station.sh` 换用户。`--host`（主机镜像）：label（含 stage0）、`base.json`、`channel.json` 的 `keyId`、无种子、`bootloader self-check`、离线 `status`、断网首启 backoff、本地测试频道首启到 READY、原生冒烟（Bundle 里全部 `.node` 逐个 `require`，`node -e`）。总是（QEMU 下除外，只跑上面的门禁）：在**裸镜像**里跑 stage 0（bootloader、断电矩阵、向量）、stage 1（`launcher/test/`，含 ZIP 解包）和 enter-station 测试，并先确认镜像里没有 python3、unzip、git；在**镜像 + 默认系统软件包**（`docker build` 联网派生一个镜像，跑完删除，即主机首启后的样子）里跑 adapter 导入、python3 的用户（终端 pty helper、受限 worker）与 Harness 测试；`--full` 跑整套 service 测试。Docker 名字前缀默认 `pf286-tii`，`TII_PREFIX` 可改 |

## 构建与检查

```sh
cd apps
docker buildx build --platform linux/amd64 --load -f workstation/kiri/base/Containerfile -t polyforge-base:dev-amd64 .
docker buildx build --platform linux/arm64 --load -f workstation/kiri/base/Containerfile -t polyforge-base:dev-arm64 .
workstation/kiri/base/test-in-image.sh polyforge-base:dev-amd64 --base          # 加 --full 跑整套 service 测试
workstation/kiri/base/test-in-image.sh polyforge-host:dev-amd64 --host --bundle W/bundle/amd64/components
```

镜像内的测试从源码加载 TS workspace 包（`@polyforge/*`）：`test-in-image.sh` 把仓库根的 `packages/`、`node_modules/` 和 `workflows/` 只读挂进容器，跑之前先在仓库根 `npm ci`；派生镜像那一步要联网（apt）。

构建要联网（拉 ubuntu、apt）；自检那一步不联网。arm64 在 x86 机器上靠 QEMU binfmt；QEMU 下 `test-in-image.sh` 只跑门禁、不跑镜像内测试组（`/proc`、计时、Landlock 与真机不同，结果不作数），arm64 的测试组以真机（Mac）为准。

主机镜像要按 digest 引用 B：用 buildx 的 `docker-container` builder 时，B 构建再加一个 `--output type=oci,dest=<目录>,tar=false`，主机镜像用 `--build-context base=oci-layout://<目录>@<digest>`（见 [../README.md「构建」](../README.md#构建)）。

## 内容

| 项 | 位置 | 说明 |
|---|---|---|
| `ubuntu:24.04` | 按 index digest 钉住 | 自带 bash、util-linux（`setsid`、`flock`、`setpriv`）、bsdutils（`script`）、tar、gzip、coreutils、mawk、findutils、apt/dpkg 与 Ubuntu 软件源的签名密钥（`/usr/share/keyrings/ubuntu-archive-keyring.gpg`，系统软件包的 `signed-by`） |
| apt（`--no-install-recommends`） | `ca-certificates` | stage 0 与 Bundle 的 HTTPS（频道、npm、nodejs.org、GitHub）和 apt 的 https 镜像。构建时 `apt-get upgrade`，带上构建当天的 updates/security 源 |
| 用户 | `node` 1000:1000，shell `/bin/bash`，passwd 家目录 = `HOME` | Ubuntu 自带的 uid 1000 `ubuntu` 用户和 `/home/ubuntu` 已删除。两种主机都以 root 运行镜像（`../enter-station.sh`），这个用户留给一次性运行 |
| 目录 | `/var/lib/polyforge/station`（0700）、`HOME`（0700）、`/workspace`（0750），均属 node | |
| label | `ai.silgrid.polyforge.base=1`、`…base.level=5` | level 是 B 的存档编号（`tools/release/lib/common.sh` 的 `BASE_LEVEL`），等于上层 stage 0 检查的 level（CONTRACT 附录 I） |

没有的（自检逐个核对）：Node、npm、npx、corepack、python3、git、unzip、ssh、curl、gcc/make、mise、govulncheck、go、pf、pi、claude、gh；`/opt/polyforge`、`/usr/local/go`、任何 npmrc；`NPM_CONFIG_PREFIX`、`npm_config_prefix`、`PREFIX`（nvm 遇到它们会拒绝工作）和 `MISE_*` 变量。

### 环境变量

| 变量 | 值 | 原因 |
|---|---|---|
| `PF_STATION_STATE`、`PF_STATION_WORKSPACE` | `/var/lib/polyforge/station`、`/workspace` | 状态卷与工作空间 |
| `HOME` | `/var/lib/polyforge/station/home` | 在状态卷上：`~/.local`（用户的 Node、Harness、gh）、Harness 配置、git 与 ssh 状态换镜像不丢。主机长期运行时 `HOME` 被启动参数改成 `/root`，那里绑定的正是这个目录（见[主机用户](../../README.md#主机用户)） |
| `PATH` | `$HOME/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin` | `~/.local/bin` 在最前：用户装在那里的 Node、gh 不会被 `/usr/bin` 里的同名命令（如 apt 装的旧版）盖住 |
| `DISABLE_AUTOUPDATER` | `1` | Claude Code 不自更新，由设置 › Harness 更新 |

### 首启之后才有的命令与用到它们的代码

| 命令 | 从哪来 | 用处 |
|---|---|---|
| `node`（Bundle 的 `runtime/bin/node`） | 每个 Bundle | stage 1、station、`bin/pf`（按 release 内路径，`process.execPath`）；不在 PATH 上 |
| `/usr/bin/python3`、`git`、`ssh`、`curl`、`unzip`、gcc/make、`libatomic.so.1` | 默认系统软件包（后台安装） | 终端 pty helper `service/workspace-shell.ts`、受限文件 worker `service/adapters/workspace-worker.py`、执行引擎的步骤脚本（没装齐时引擎不启动，「组件未装好」）；git over ssh；项目的检查 |
| `gh` | 默认列表，`service/github.ts` 的安装器装到 `~/.local/bin` | GitHub 登录与推送 |
| `node`、`npm`（用户的） | 设置 › Harness 的「安装 Node.js」（nodejs.org LTS 装到 `~/.local`）或用户自己（nvm 等，链接到 `~/.local/bin/node`） | Pi、Claude Code 的安装与运行（`service/harnesses.ts`、`service/node-install.ts`） |

B 自己就有、产品直接用的：`/bin/bash`（`service/workspace-shell.ts`、`kiri/enter-station.sh`）、`setsid`（`enter-station.sh`）、`script`（`service/claude-account.ts`）、`tar`+`gzip`（gh 与 Node 的安装）、`du`（`launcher/supervise.mjs`）、`awk`、`getent`、`find`、`chown`（`enter-station.sh`）、`apt-get`/`dpkg`/`dpkg-query`（`service/system-packages.ts`）、`/bin/sh`。

## 自检（`selfcheck.sh`）

任何一项不满足就以 `selfcheck: FAIL …` 退出 1，并逐行打印测得的事实：

- Ubuntu 24.04、`uname -m` 与目标架构一致；
- 环境变量（上表，PATH 逐字比较）；没有 `PI_CODING_AGENT_DIR`、`CLAUDE_CONFIG_DIR`、`NODE_VERSION`、`YARN_VERSION`、`NODE_OPTIONS`、`NPM_CONFIG_PREFIX`、`npm_config_prefix`、`PREFIX`、`MISE_*`；
- passwd/group 条目、无 `ubuntu` 用户、三个目录的属主和权限；`--build` 时 `HOME`、`/tmp`、`/var/tmp` 必须为空（命名卷第一次挂载时会把镜像里的 HOME 复制进卷）；
- 上面「没有的」命令都不在 PATH 上，那些路径都不存在；
- CA 证书包、Ubuntu 软件源密钥存在；`bash`、`setsid`、`flock`、`setpriv`、`script`、`tar`、`gzip`、`apt-get`、`dpkg` 等存在；
- root 下：setuid/setgid 文件正好是 ubuntu:24.04 自带的 12 个（多一个就失败）；`/tmp`、`/var/tmp` 之外没有全局可写的文件或目录；打印包的个数。

## 上层（`../Containerfile`）

主机镜像在 B 之上只加两层（构建命令与输入见 [../README.md「构建」](../README.md#构建)）：

1. 一条 `COPY`：整个 `/opt/polyforge/bootstrap/`，在不进最终镜像的 `bootstrap` 阶段拼好——stage 0 `bootloader`（Go 静态程序，由构建上下文 `bootloader` 给出，`make bootloader-build` 构建）、`enter-station.sh`、新格式 `channel.json`、`base.json`（level 5、stage0 3，用 `printf` 写出，不用解释器）。镜像不带种子 Bundle：空卷首启时 stage 0 从频道下载并验签最新 Bundle（`../../boot/CONTRACT.md` 附录 B、I）。
2. 一条 `RUN --network=none` 自检（只建 `/usr/local/bin/pf` → `bootloader` 的链接）：没有 node、python3、unzip，`channel.json` 的 `keyId`（默认 dev key）、没有 pf 与种子、bootstrap 目录正好四个文件、`bootloader self-check` 的输出逐字节等于预期（abi 1、stage0 3、本版本与 level），清单见 `../README.md`。

`ENV` 只加 `NODE_ENV=production`、`XDG_CONFIG_HOME`、`POLYFORGE_DATA_DIR`；`USER node`、`ENTRYPOINT ["/opt/polyforge/bootstrap/enter-station.sh"]`、`CMD ["/opt/polyforge/bootstrap/bootloader","boot"]`。不设 `WORKDIR`。label 继承自 B（`ai.silgrid.polyforge.base=1`），`…base.level` 设为本镜像的 level，另加 `…stage0=3` 与 `org.opencontainers.image.revision`。

## 体积

level 5（本版实测，2026-12-10 构建）：94 个 Debian 包（ubuntu:24.04 自带的加 `ca-certificates`、`openssl`），文件系统 amd64 86.4 MB / arm64 108.9 MB，`zstd -19` 后 22.2 MB / 21.0 MB；`docker save`（层已 gzip）41.3 MB / 40.1 MB。对照 level 4：约 190 MB/架构（Node、mise、govulncheck、python3、git、build-essential 都在 B 里）。默认系统软件包首启时联网下载约 250 MB 的 apt 包（build-essential 是大头），之后只在换容器（换镜像、重装）时再装。

## 升级钉值

| 钉值 | 怎么取新值 |
|---|---|
| `UBUNTU` | `docker buildx imagetools inspect ubuntu:24.04` 的 index `Digest` |
| `PF_BASE_LEVEL` | B 的内容变化（换 Ubuntu 快照、加减包）就是新的存档：R 按 level 归档 B（`ARTIFACTS/base/L<level>/`），源码变了而 level 不变会在 base 步骤停下。level 也是 stage 0 检查的值，提高它要同时改 `internal/bootloader` 的 `Level`、`tools/release/lib/common.sh` 的 `BASE_LEVEL` 与 `../Containerfile` 的默认值（CONTRACT 附录 I10） |

改完后两种架构各构建一次，再跑 `test-in-image.sh … --base`。若 Ubuntu 的 setuid 集合变了，自检会列出差异，确认后更新 `selfcheck.sh` 里的清单。apt 包版本不钉（跟随构建当天的 Ubuntu 源，安全更新随之进入）；默认系统软件包也只锁到 Ubuntu 发行版，装上的版本在健康检查里看。
