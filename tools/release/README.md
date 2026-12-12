# 发布脚本 dev-release.sh

把 Polyforge 发布到自建分发频道 `https://dl.polyforge.silgrid.ai/channels/<频道>/`（主页 `https://polyforge.silgrid.ai`）。三个公开频道一套机制：`release`（正式版）、`rc`（预览版）、`dev`（开发版）。频道名就是目录名，也是签名信封里的 `channel` 字段；三个频道用同一把钥匙签名，密钥名固定 `dev`（key id `dev-1a312310322d2bf5`，公钥 `dl/keys/dev.pem`）；同一条发布流程，只差目标目录。没有 `stable` 频道。`test` 只是 kit 演练（和 VM 的 `channel-e2e.sh`）用的频道，签名用一次性钥匙（密钥名 `test`）。用户在主机和 Mac 应用里自己选跟哪个频道；切换只往前走（所选频道的最新版比当前新才升级，不降级）。旧频道（老服务器 pf286-dev-bundle-http 上的 `/bundle/dev`、`/bundle/dev2`）rc.1 起退役（polyforge#337）：发布不写、不读、不在线核对它，也不要求它在运行。顺序固定，每次都直接执行它，不再临场拼脚本。

```bash
R=<发布 worktree>/tools/release                                                                         # 见「发布 worktree」：发布的就是它的 HEAD
$R/dev-release.sh full   --version 0.3.0-rc.4 --channel rc --commit <sha> --until rehearse            # 全部构建、冒烟、演练，不发布
$R/dev-release.sh full   --version 0.3.0-rc.4 --resume publish-vm                                       # owner 批准后从发布续跑
$R/dev-release.sh bundle --version 0.3.0-rc.4 --resume verify --only test-browser,test-local           # verify 只重跑失败的子项
$R/dev-release.sh bundle --version 0.3.0-rc.5.dev.1 --channel dev                                      # 开发版：只动了页面、主机服务、launcher 或 pf
$R/dev-release.sh app    --version 0.3.0-rc.5 --channel rc                                             # 只动了 Mac 应用或安卓 App
$R/dev-release.sh image  --version 0.3.0-rc.5 --channel rc [--security]                                # 很少：升 level、修 stage 0、安全更新
$R/dev-release.sh full   --version 0.3.0 --channel release --dry-run                                   # 正式版：只打印每步的命令和参数
$R/dev-release.sh site   --channel rc --dry-run                                                         # 只发主页：打印主页 diff（见「只发主页」）
$R/dev-release.sh site   --channel rc                                                                   # 只发主页：stage → rehearse → publish-vm
$R/dev-release.sh full   --rehearsal --version 0.3.0-rc.5 --commit <sha>                               # 发布演练：test 频道、一次性密钥，到 rehearse 为止（见「发布演练」）
```

参数说明：

- `--version V`：本线（`lib/entry.sh` 的 `LINE`，0.3.0）的发布版本，准入和排序都用产品的 `packages/shared/src/release-order.mjs`（`lib/release-version.mjs`），kit、stage.mjs、pf-channel、主机和应用比法一致：`0.3.0-rc.N`、开发版 `0.3.0-rc.N.dev.M`（排在 `0.3.0-rc.N` 之前、`0.3.0-rc.(N-1)` 之后）、正式版 `0.3.0` 和它之前的开发版 `0.3.0.dev.M`、桥接版本 `0.3.0-rc.3.1`、旧的 `0.3.0-dev.N`；`beta.N`、前导零不收。版本必须新于所选频道全部上线系列（preflight 与 stage）。运行目录、镜像标签、Docker 前缀取 `version_tag`：`rc4`、`rc5dev1`、`rc3-1`、`v0-3-0`、`dev26`（`pf286-rc5dev1-`）。
- `--channel CH`：要发布的分发频道 `release`、`rc` 或 `dev`，**没有默认值**；记进 `W/release.env`，续跑不能换。`test` 只给演练和只发主页用。
- `--until STEP`：跑完 STEP 就停（例如 `rehearse`：什么都没发布，生成未完成的 handoff）；之后用 `--resume <下一步>` 接着跑。
- `--commit SHA`：本次要发布的提交（可以是短 sha 或 ref，解析成完整 sha 记进 `W/release.env`）；HEAD 不是它就拒绝（dev-release.sh、preflight、freeze 各查一次）。不给：发布 HEAD。
- `--only CHECK,...`：只和 `--resume verify` 一起用，见「verify 只重跑失败项」。
- `--rehearsal`：只用于 full，见「发布演练」。
- `RELEASE_RUN_LOCK_WAIT=<秒>`（环境变量）：发布锁被占时最多等这么久；不设就立即拒绝。演练和发布共用这把锁。
- pf 不再有输入参数（`--pf-artifact`、`--pf-from-git` 已删除）：pf 与源码来自同一个提交（pf 步骤）。
- 运行环境里的 `NODE_ENV` 一律清掉（`lib/common.sh`）：`NODE_ENV=production` 会让 `npm ci` 不装 devDependencies。

## 离线原生主机制品信封

`native-envelope.mjs` 是维护者本地使用的独立工具（Node 24），不读取发布配置、不访问频道、不解包或执行归档里的程序，也不由 `dev-release.sh` 调用。现有分组件 Bundle 的发布与信封不变。

将 `apps/workstation/bundle/native-package.mjs --unsigned` 的原生 `.tar` 放在受控的私有暂存目录，操作期间不修改。签名前从**可信的本地打包输出**取得该 tar 的 SHA-256（例如同一次受控打包写出的 `.sha256` 第一列；不信任随未知 tar 一起送来的 sidecar，也不从待签 tar 自行计算预期值）。两个命令都要明确传入选定的版本、平台、最低客户端版本、频道和事先钉定的 Ed25519 SPKI 公钥 PEM。`sign` 只从标准输入读私钥，并用钉定的公钥核对签名；不会覆盖既有输出。

```bash
# 从仓库根执行。签名命令的 stdin 由调用方提供 PEM；不可把私钥放进参数、变量或输出。
node tools/release/native-envelope.mjs sign --tar "$tar" --sha256 "$trusted_sha256" \
  --channel rc --version 0.3.0-rc.5 --platform linux/amd64 --min-client 0.3.0-rc.5 \
  --published "$utc" --public-key "$pinned_public_pem" --out "$manifest"
node tools/release/native-envelope.mjs verify --tar "$tar" --envelope "$manifest" \
  --channel rc --version 0.3.0-rc.5 --platform linux/amd64 --min-client 0.3.0-rc.5 \
  --public-key "$pinned_public_pem"
```

- 输出文件是现有 `{key,payload,signature}` Ed25519 信封：`key` 仍为 `dev-<公钥 SPKI SHA-256 的前 16 位十六进制>`。签名覆盖原始 payload 字节。payload 恰有八个字段：`schema: 1`、`kind: "native-host"`、`channel`（`release` 或 `rc`）、`version`（正式版或 RC）、`published`（`YYYY-MM-DDTHH:MM:SSZ`）、`platform`（`linux/amd64`、`linux/arm64` 或 `darwin/arm64`）、`minClient`（Polyforge release payload 版本）、`sha256`（整个原始 tar 的 64 位小写十六进制摘要）。它不是旧 `bundle` 信封，不含组件、路径或信任配置。
- 两个命令均用现有 `verifyNativeTar` 检查摘要、布局、树清单及可执行文件架构（Darwin 为 arm64 Mach-O 且不带 Linux unit 模板），再比对 `.release.json` 的版本、平台与 `minClient`。`verify` 先验签并核对所选频道和制品，再检查 tar，全部通过才向 stdout 输出原始 payload JSON（无换行）。没有无签名或旧格式回退；失败退出 1。
- 客户端用既有 `openEnvelope` 和调用方钉定的频道公钥，期望 `kind: 'native-host'` 与所选版本，再检查 `schema`、平台、`minClient` 和摘要；归档仍须逐字节匹配摘要。此工具不决定频道路径、不接通安装入口。离线自测：`node --test tools/release/test/native-envelope.test.mjs`（测试依赖按仓库锁文件安装，钥匙只在内存或管道中）。

### 离线暂存已签名的原生主机包

在私有本地镜像副本上，`vm/lib/stage.mjs build` 的 `items.json` 可传入 `{"channel":"rc","version":"0.3.0-rc.5","items":[{"kind":"native-host","platform":"linux/amd64","minClient":"0.3.0-rc.4","file":"/path/host.tar","envelope":"/path/manifest.json"}]}`。传入匹配的 `--published` 和 `--key-name dev`、钉定的 `--public-key`；stdin 的现有签名接口仍用于频道索引，不重签原生信封。验过原始信封、摘要、布局及元数据后，原样写入 `manifest.json` 和 `manifest-<version>.json`，tar 位于 `dl/channels/<channel>/bundle/<platform-slug>/<version>/polyforge-host-<version>-<platform-slug>.tar`。文件大小只记在上传清单，不改签名 payload；`verify-tree` 复核原生 tar 和信封。

原生暂存仅接受 `release|rc`；Darwin 使用 `bundle/darwin-arm64`，不使用 Mac 客户端的 `mac/` 系列。Darwin 主机仅供同一台 Mac 本机使用，不支持远程管理。本地夹具覆盖 promote、验签验包、保留和回退；未接正式发布或 `test` 演练。

## 发布 worktree（从提交发布，RELFLOW2，plan-repo §3 第 10 条、§4）

一次发布发的是一个提交：kit 所在 checkout（`lib/common.sh` 的 `REPO` = `tools/release/../..`）的 HEAD。源码（freeze 把整个提交 `git archive` 成 `W/source`）、pf 与其中的 AIHub（pf 步骤从同一个 tar `make dev-build`）、页面（verify 的 build:web）都来自它。下文的 V 指这个提交里的 `apps/`：冻结后就是 `W/source/apps`（步骤里的 `$P`），precheck 读的是 checkout 的 `apps/`（`$APPS`）。

R 只在专用的发布 worktree 里运行：detached 在要发布的提交上、干净（没有改动和未跟踪文件；被忽略的 node_modules 不算）。preflight 三项都查，freeze 再查一次：

```bash
PR=<集成 worktree>                                                     # 例如 repos/polyforge-286-pr，分支 polyforge/polyforge-286
git -C "$PR" worktree add --detach "$(dirname "$PR")/release" <sha>    # 第一次：建发布 worktree（之后一直用它）
git -C "$(dirname "$PR")/release" checkout --detach <新 sha>           # 下次发布：移到新提交（worktree 必须干净）
"$(dirname "$PR")/release/tools/release/dev-release.sh" bundle --version 0.3.0-rc.N --channel rc --commit <sha>
```

- 发布 worktree 不需要 `npm ci`：依赖装在 `W/source` 里（deps 步骤，仓库根 `npm ci`）。
- **发版前拼接**：提交里不能有等待拼接的片段（`.polyforge/fragments.conf` 声明的目录，例如 `docs/upgrade.d/`）。发版准备时在集成分支上跑 `GOWORK=off go run ./tools/fragments assemble`（把片段逐字节接到 `docs/upgrade.md` 末尾并删掉片段），提交合入后再冻结；preflight 与 freeze 都查（`lib/common.sh` 的 `fragments_assembled`），有片段就停下并列出。冻结后的修复又带了片段，就再拼一次。说明见 docs/contributing.md「Upgrade notes: fragments」。
- 发布途中要修 R：在 lane 分支改、合进集成分支、提交，再把发布 worktree 移到新提交。新旧提交之间的改动全部在 `tools/release/**` 里时可以直接 `--resume <step>`（用新的 R，快照仍是冻结的旧提交，dev-release.sh 会打印说明）；改到别处就只能 `--resume freeze`（重建快照，之后各步全部重跑），dev-release.sh 会拒绝更晚的续跑。
- 只发主页（site）也从提交取 `apps/site`、`apps/workstation/channel/{envelope.mjs,segfetch.sh}` 与导出 skill 的三个文件（`apps/workstation/migrate-v02/{kit.mjs,export-v02.mjs,skills/export-v02/SKILL.md}`），同样要求干净、detached。

版本准入与排序：`lib/release-version.mjs`（`version_valid`、`version_in_line`、`version_cmp`）与 `vm/lib/stage.mjs` 都从同一 checkout 导入 `packages/shared/src/release-order.mjs`；preflight 用 stage.mjs 比较镜像目录的上线系列，staging 另查 index 并计算保留顺序。它不替代服务端部署 SQL 的版本范围。规则源是 `tools/release/gen-release-order.mjs`；从仓库根用 `node tools/release/gen-release-order.mjs --write` 同步 JS（shared/S0/S1）和 `pf-channel` 内嵌的 Python 段，发版自测用 `--check` 检查漂移。不要手改生成物。

## 发布类型（SEEDLESS，dev.27 起）

镜像不再带种子 Bundle（`V/workstation/boot/CONTRACT.md` 附录 B：空卷首启由 stage 0 从频道下载并验签最新 Bundle），所以镜像、Bundle、客户端按各自的节奏发：

| 类型 | 何时 | 发布什么（`stage_kinds`） | 冒烟 |
|---|---|---|---|
| `bundle` | 频繁：页面、主机服务、launcher、pf | 两个架构的 Bundle 信封。**从不发客户端或 APK** | `smoke-bundle`：现有无种子镜像空卷首启直接装本版本（本地频道副本）；`knob-audit` |
| `app` | Mac 应用或安卓 App 有改动 | mac-app（应用不带主机镜像；信封的 baseLevel、stage0、image 取频道上线的 base/arm64，`live_mac_base` 验签读出）、android-apk（有 pin 时，且必须带源码存档） | mac 的检查、`android-smoke`（主机用频道上线 Bundle 的 station/web）、`knob-audit` |
| `image` | 很少：升 level、修 stage 0、安全更新（`--security`） | base ×2（base/amd64 给 Linux 安装包，base/arm64 给 Mac 应用下载）、deps（caddy）、installer、key、mac-app。Bundle 只打包作冒烟输入，不上频道 | 镜像门禁（9 道）、smoke-local、ssh-e2e、drill、smoke-bundle、knob-audit |
| `full` | 三样一起（dev.27） | 全部 | 全部 |

每个镜像/客户端信封都带 `stage0`（`STAGE0`=3）与 `security`（缺省 false，`--security` 置 true），Bundle 信封同样带（package.mjs `--stage0 --security`；门槛是 `requires.base`=`BUNDLE_REQUIRES_BASE`=`BASE_LEVEL`=5：Bundle 自带 Node，只有 Go stage 0 `bootloader` 的镜像能运行，更老的主机 `check` 得到 `base-required`）。镜像为 level 5（dev.27 的 level 2 = apt 安全更新；dev.29 的 level 3 加 curl 与 govulncheck；dev.31 的 level 4 加 build-essential；level 5 换 Go stage 0），`BASE_LEVEL=5`；level 变了，base 步骤按新 level 构建一次两种架构的 B 并存档到 `ARTIFACTS/base/L5/`，之后的发布复用。

## 流程（full）

`preflight baseline freeze deps verify verify-installer pf aihub package bundle-check base images caddy installer mac smoke-local ssh-e2e drill smoke-bundle android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff`

bundle：`preflight baseline freeze deps verify pf aihub package bundle-check smoke-bundle knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff`。

app：`preflight baseline freeze deps verify mac android-smoke knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff`。

image：`preflight baseline freeze deps verify verify-installer pf package bundle-check base images caddy installer mac smoke-local ssh-e2e drill smoke-bundle knob-audit stage gates rehearse publish-vm prune-vm docker-restore secret-scan handoff`。

dev.28 及以前的计划还有老格式双发 `publish-legacy` 与老格式冒烟 `smoke-amd64`、`smoke-arm64`；dev.29 冻结 dev2（`DEV2_FROZEN=0.3.0-dev.28`：dev.29 起的 Bundle 是 TS pf 的，dev.22–25 的运行时跑不了），dev.30 删掉了这些步骤、`package.mjs` 的 `legacy/` 产物与各处冻结分支；rc.1 起旧频道整个退役，preflight 不再断言 `/bundle/dev`、`/bundle/dev2`。

所有验证（含全部冒烟、stage、安全门 gates 与 rehearse）都排在发布步骤 `publish-vm` 之前；任何一项失败，运行就停下，频道、VM 和镜像目录都不会变。

每一步都在看门狗下运行（`run_watched`，lib/common.sh；RELFLOW D）：工作超过 `step_limits` 的超时（约为 dev.27 该步最长耗时的 3 倍以上）退出 124，停滞阈值内日志不长、`L/steps/<NN>-<步>.log.progress` 不变、步骤的进程也不读不写（`/proc/<pid>/io` 的 rchar + wchar）退出 125；等 `HEAVY_LOCK` 的时间（会话里还没有子进程的 `flock`）既不算停滞也不计入超时。停下时整个会话先 SIGTERM、10 秒后 SIGKILL，日志末尾有「看门狗」行和当时的进程，dev-release.sh 打印原因和续跑命令。

`--keep-going`（RELFLOW C）：`keep_going_step` 里的检查（smoke-local、ssh-e2e、drill、smoke-bundle、android-smoke）失败时记下、接着跑后面相连的检查，到下一个别的步骤之前停下并一次列出全部失败（续跑命令也带 `--keep-going`）；步骤拿到 `SMOKE_KEEP_GOING=1`，ui-check.mjs 的各段（`lib/smoke/keepgoing.mjs`）也都跑完再一起报失败。不加时与以前一样，第一处失败就停。

## 每步做什么

| 步骤 | 模式 | 内容 | 主要产物、日志 |
|---|---|---|---|
| preflight | 两种 | 发布 worktree：干净、HEAD detached、HEAD = `--commit`、没有等待拼接的片段；本地门禁：仓库钉的公钥 `tools/gate/release-public.pem` 的 key id 是 `DEV_KEY_ID`，HEAD 有它验得过的签名结果（`GATE_RECORDS/<提交>.result`，`tools/gate/gate.sh --release` 写的：release 组齐全、每项 0；`common.sh` 的 `gate_result_check`），没有就停（演练只提示）；提交里有根锁文件与 client/workstation/site 的入口文件。工具（有 pf 步骤时还要 go、make）；有 aihub 步或构建镜像的计划（bundle、image、full；`builds_with_qemu`）查 docker buildx 和 arm64 运行探针（记录的 arm64 起点镜像里 `uname -m` = aarch64，binfmt 的 qemu-aarch64 重启后会丢）；有 aihub 步的计划查快照 `.polyforge/deploy.sh` 有服务器模式（`--on-server`，`aihub_deploy_ready`：没有它，Mac 应用的「升级…」装不上这一版的 aihub 系列）；xtrace 关闭；私钥 0600（只看权限）；公钥的 key id = `dev-1a312310322d2bf5`（镜像 channel.json 的 keyId）。有 smoke-bundle 时实跑查 M 起点镜像在本机且 ID 一致（`m_image_ok`）。本版本新于频道（镜像目录）的全部上线系列；app：镜像目录里频道上线的 base/arm64 验签通过（Mac 应用配对它，`live_mac_base`；不再要 `artifacts/image/<v>/arm64` 存档）；实跑时只读问 VM（helper sha = kit、无锁、ledger +a、VM = 镜像目录）、两个站点证书 ≥ 14 天。full：caddy 钉值一致（本机 `caddy:2.10.2-alpine` 的 ID 与来源 digest、`artifacts/caddy/caddy.json`、`compose.linux.yaml` 不写别的 digest）；B 存档完整或待构建；本版本镜像 tag 不存在。 | — |
| baseline | 两种 | 清掉同版本早先运行的残留（只清 `pf286-devN-` 或 `pf286-rcN-` 前缀），记录容器、卷、网络、镜像、运行中容器的 StartedAt。 | `W/baseline-*.txt` |
| freeze | 两种 | 再查发布 worktree（干净、detached、HEAD = `--commit`、没有等待拼接的片段），把整个提交 `git archive` 成 `W/source.tar` 并解到 `W/source`，记 `W/source-commit.txt`，算指纹（略过 node_modules、out、.cache、test-results、.build、.swiftpm 与 `apps/client/release`；文件与符号链接数必须等于提交的条目数）；与上次发布的提交（`LAST_COMMIT`）`git diff --name-status -M`。 | `W/source-commit.txt`、`W/source.tar`、`W/source-files.sha256`、`W/source-changes-vs-last.txt` |
| deps | 两种 | `W/source` 根目录 `npm ci --include=dev --ignore-scripts`（workspaces 的唯一锁文件），client 的 `node_modules/electron` 链到根的 electron（`test/desktop-smoke.mjs` 从 client 目录找它），再单独装 Electron 二进制（`snapshot_deps`）。先删掉根与各 workspace 的旧 `node_modules`（`npm ci` 只清空不重建目录），在发布工具的 umask 022 下装（dev-release.sh、precheck.sh 开头设定，不管调用者的 umask）：images 的镜像内测试以 node（1000:1000）读挂载进去的 `node_modules`（images 开跑前核对它们其他用户可读）。 | `L/deps-*.log` |
| verify | 两种 | 14 项（`lib/verify-items.sh`，本地门禁的 G8 用同一份命令）：typecheck、unit、browser、e2e:workstation、desktop、local、service typecheck/test、kiri+bundle、**boot**（stage 0 含断电矩阵与向量）、**launcher**（stage 1，含两级集成）、**channel**（envelope.mjs、segfetch.sh）、migrate、**site**（build.mjs、install-mac.sh）；然后 build:web。本机 HTTP 的几项在只有 lo 的网络命名空间里跑；test-local 另在自己的 pid 命名空间里（应用用 `/bin/ps -A` 区分自带的 Kiri 守护进程与别人的，本机若跑着 Kiri——如 polyforge 主机自己的引擎——会被当成别人的）。按项复用门禁记录（工具链相同、那次是 0、之后改的文件都不是该项的输入；见「复用集成门禁」），其余照跑，test-browser 与其余各项两路并行（负载高时串行）；`--resume verify --only` 只重跑列出的子项。 | `L/verify/<项>.log`、`exit-codes.tsv`、`reused-from.txt`、`W/web` |
| verify-installer | full | `WORKSTATION_TEST_REAL_COMPOSE=1 test-install-workstation.sh` | `L/installer-real-compose.log` |
| pf | 两种 | CONTRACT 附录 D：TS pf 由快照 `W/source` 的 `packages/pf-cli/scripts/build.mjs` 打成单文件 JS（`--version v<版本> --commit <冻结的提交>`），两种架构同一份字节，放进 `<arch>/pf`；内置 AIHub 把 freeze 的 `W/source.tar` 解到 `W/pf-src`，每架构 `make dev-build VERSION=v<版本> COMMIT=<冻结的提交> OUT=<arch>/aihub`（cmd/aihub，GS 合入前这一步打不出 AIHub，`aihub --version` 核对会停下）；workflows、skills/polyforge 与 skills/output-format 取自同一个 tar；`node amd64/pf --json version` 核对版本与提交；镜像的 stage 0 也在这里构建：每架构 `make bootloader-build OUT=<arch>/bootloader`（`CGO_ENABLED=0`、`-trimpath`、无 build id，可复现），核对是该架构的静态 ELF（没有程序解释器）；SHA256SUMS 含两种架构的 pf、aihub 与 bootloader。 | `W/pf-artifact/` |
| aihub | bundle、full | 共享 AIHub 的频道文件（polyforge#302；Mac 应用设置里的「升级…」把它们下到 AIHub 的服务器上，由部署包里的 deploy.sh 装）。每架构一个镜像：快照的 `deploy/Dockerfile`，aihub 就是 pf 步骤的 `W/pf-artifact/<arch>/aihub`（与 Bundle 的内置 AIHub 同一份字节，gates ② 对上传再核一遍；`install -m 0755` 进构建上下文，不随发布 shell 的 umask 077 成 0700）；本次自己的 docker-container builder 构建，载入为 `PFXaihub:<arch>`，同一次构建由 BuildKit 写出存档（`--output type=docker,dest=…,compression=uncompressed`，同 images，不用 `docker save`）。核对（`common.sh` 的 `aihub_image_ok`，不碰 Docker、逐项有测试）：镜像平台 linux/<arch>，入口是 `/aihub`、没有 Cmd（inspect 存成 `W/aihub/inspect-<arch>.json`）；存档 index.json 一个镜像、manifest.json 的 Config = 镜像 ID；镜像里 `/aihub` 的 sha256 = SHA256SUMS 的 `<arch>/aihub`，`/aihub --version` 恰为 `v<版本>`；无网络、空 /data 起容器，120 秒内 127.0.0.1:8080 有 HTTP 应答（arm64 在 QEMU 下）。构建要联网：`deploy/Dockerfile` 的底座 `debian:bookworm-slim` 来自 Docker Hub（浮动 tag，未钉 digest），构建里 `apt-get install` 走 Debian 源。存档 `zstd -19` 成 `polyforge-aihub-<v>-<arch>.tar.zst`，描述文件写 platform、imageId、manifestDigest、aihub.sha256。部署包 `polyforge-aihub-deploy-<v>.tar.gz`（`common.sh` 的 `aihub_kit`；deploy.sh 没有 `--on-server` 就拒绝）：快照的 `.polyforge/deploy.sh`、`deploy/sql/<版本>/`（`sql/SHA256SUMS` 逐个文件封住，服务器模式核对）、`deploy/docker-compose.yml`、`released-versions`（服务器可能运行的版本：v* tag 加 releases.tsv 记的发布，`released_versions`；运行中的预发布版本不在里面就拒绝）。打包前先核目录冻结（`sql_frozen`：快照里每个 `deploy/sql/<v>` 与每个已发版本——v* tag、releases.tsv 第 6 列的提交——发出的同名目录逐字节相同，退役 v2.x 除外；不同或读不到就停），按名排序、属主 0、mtime = 发布提交的时间，同一提交打出的字节相同。只在 bundle、full：gates ② 要同一次上传里的 Bundle。 | `W/aihub/`、`L/aihub-image-<arch>.log`、`L/aihub-probe-<arch>.log` |
| package | 两种 | `package.mjs --aihub-sha256 <SHA256SUMS 里 <arch>/aihub 的> --runtime <Node 目录> --published <本次> --requires-base 5 --stage0 3 --security <SECURITY> --key-name dev --expect-key-id dev-…`，每架构：5 个组件 ZIP + 签名信封（stage 原样上传；没有种子 `release.json`，也没有老格式 `legacy/`）；私钥只走 stdin。Node 目录 = `bundle/runtime.json` 钉住的 nodejs.org tarball（按 sha256 核对）解出的 `bin/node` 与 `LICENSE`，下载一次存在 `ARTIFACTS/node/<版本>/<arch>/`（`common.sh` 的 `runtime_dir`）。 | `W/bundle/<arch>/` |
| bundle-check | 两种 | 信封验签与 payload（published、requires.base、5 组件、sha/size）；组件分别解包，树摘要用 stage 1 自己的 `launcher/tree.mjs` 重算；`station/station.mjs`、`station/hub-key.mjs` = 用快照的 `bundle/build-station.mjs`（以 `bin/pf --json version` 盖戳）重建的字节，`station/src.ts` = 快照的占位 `bundle/station-src.ts`，station 里不再有 service 的 `.ts`；`bin/pf` = 固定包装 `PF_WRAPPER`，`bin/pf.mjs`、`station/aihub/aihub`、`station/skills/polyforge`、`station/skills/output-format`、workflows = 制品，`station/skills` 只有这两个和 `import-v02`，`station/launcher` = 快照 launcher 的发货文件，`station/migrate-v02` 与 `station/skills/import-v02` = 快照 `migrate-v02/` 的发货文件（无 test/、e2e/），`station/pi-extensions/workflow-author/index.ts` 与 `workflows/_authoring/SKILL.md` 在，其余 station = 快照 service，上次发布的 `export-v02.mjs` 是本次的或登记在 `import-v02.mjs` 的 `KNOWN_EXPORTER_SHAS`（`exporter_registered`），`runtime/` = 同一 Node 目录，web = `W/web`，页面 JS 无禁用文案（`page_text_scan`；这两项 precheck 冻结前已经对 checkout 跑过）；没有 `release.json` 与 `legacy/`。 | `W/bundle-check/` |
| base | image、full | 基础镜像 B（level `BASE_LEVEL`）：`artifacts/base/L<level>/<arch>/{oci/, base.json}` 已有就核对（blob 字节、记录、快照 B 源码 sha）复用；没有才用本次自己的 docker-container builder 构建 OCI 布局。B 源码变了直接停：重建 B 是升 level 或安全更新的决定。 | `artifacts/base/L<level>/<arch>/` |
| images | image、full | `kiri/Containerfile`：`FROM` B（`--build-context base=oci-layout://…@digest`）+ stage 0（构建上下文 `bootloader` = pf 步骤为该架构构建的静态 Go 程序，`W/pf-artifact/<arch>/bootloader`）、`PF_IMAGE_VERSION`=本版本，**无种子**，keyId 用 Containerfile 默认（dev）。门禁 `test-in-image.sh --host --bundle W/bundle/<arch>/components`（不带 `--key-id`，`TMPDIR=W/tmp`）：9 项门禁（含离线首启 backoff、本地测试频道首启到 READY，以及原生冒烟：在镜像里逐个 `require` 本次同架构 Bundle 里的全部 `.node`，跑 `git --version`、`ssh -V`、`node -e`），两架构都必须全过，通过的门禁不是 9 道也停；amd64（本机架构）的镜像内测试组必须过，arm64 在 QEMU 下不跑镜像内测试组（QEMU 下的结果不作数，arm64 的测试组在真 Mac 上跑，`apps/TESTING-real-devices.md` S1）。另核对：层 = B + 2、label、channel.json、Env = B 的 Env + 3 个预期变量、User/入口。存档由 BuildKit 在同一次构建里写出（`--output type=docker` 载入，加 `--output type=docker,dest=W/image-<arch>/image.tar,compression=uncompressed`；不用 `docker save`：Kiri 自带 CLI 的 save 不带 index.json（主机的 docker 包装会补齐，polyforge#323），polyforge#299）。两个存档都用多线程 `zstd -19 -T0` 压缩（单线程慢约十倍）：amd64 的存档成 Linux 主机镜像；arm64 的存档经 `kiri/export-base.mjs`（核对存档是该镜像 ID、zstd -19 -T0、Node zstd 解压核对）成 Mac 主机镜像（MACSPLIT，dev.31：频道的 base/arm64，Mac 应用首次启动与「升级镜像」下载），描述文件 = base.json + manifestDigest。 | `KIRI_REPO:286-devN-<arch>`、`W/image-<arch>/`、`W/host/polyforge-base-<v>-{amd64,arm64}.tar.zst`、`W/host/polyforge-base-<v>-arm64.json` |
| caddy | full | `artifacts/caddy/` 里的 zstd docker save（只做一次，之后逐字节复用；经快照的 `oci-fixup.mjs` 补齐 index.json，Kiri 的 save 不带，polyforge#323）与 `caddy.json`；每次核对 sha、大小、镜像 ID、平台。 | `W/caddy/` |
| installer | full | `package-installer.sh --base --caddy --caddy-source --channel`；核对 image.json 的 base/caddy 与 channel.json。 | `W/installer/` |
| mac | app、image、full | 应用不带主机镜像（MACSPLIT，dev.31）：`Resources/kiri` = start.mjs、Kiri 运行时、`release.json`（`PF_APP_RELEASE`=本版本，`minBaseLevel`=`kiri-pin.mjs` 的 `MIN_BASE_LEVEL`，`dev`=`PF_APP_DEV`：只有 dev 频道的包是 `true`，即开发版应用）。`W/mac-base.json` 是应用配对的 arm64 base（image/full：本次 images 的 arm64 导出；app：频道上线的 base/arm64，验签），其 level 必须不低于 `MIN_BASE_LEVEL`，它的 version/level/imageId/stage0 进 mac-app 信封（dev.30 的主机页与主页照旧读）。package:mac 在发布工具的 umask 022 下跑（077 下 ZIP 里是 0700 目录、0600 文件）。verify-mac.py（`kiri_checks`：没有 base/、release.json 对、配对的 base 够 level；ZIP 每一项其他用户可读），对打包产物跑 test:desktop；交付目录 `Polyforge-<v>-arm64.zip`、UPGRADE.md、SHA256SUMS（不再有 rollback-to-previous.sh）。 | `W/delivery/` |
| smoke-local | image、full | 先 `msmoke.py prepare` 建本地测试频道（一次性密钥，V 的五个组件 ZIP 与本版本逐字节相同）。安装包解开后从包里跑 V 的 `smoke-local.sh`：http、https、http-remote、aihub（必须 `AIHub: running`），镜像是 amd64 镜像加一份指向本地频道的 `channel.json`（`msmoke.py local-channel`：宿主网络的 Caddy 绑在 `LOCAL_CHANNEL_SUBNET` 网络的网关上，任何容器都能到；建网后先让一个一次性容器加入，引擎可能这时才把网桥建起来，Kiri 就是），无种子镜像首启从它装 V，每个模式都核对 Bundle status 的 `running.version` = 本版本（不接受首启拿线上频道的版本，INTEG2）；`lib/smoke/msmoke.py`（主机容器按 dev.31 的 Mac 应用的方式起：`--privileged --user 0:0`、`PF_STATION_USER=0:0`、`IS_SANDBOX=1`，与 `kiri/start.mjs` 相同（MACROOT），`smokelib.HOST_START`）：同一测试频道上的 upgrade（空卷首启装 V 再升 V.1）、rollback-broken、revert；对外访问 Headscale e2e（测试频道、测试镜像）。 | `L/smoke-local-*.log`、`smoke-local-exit-codes.tsv` |
| ssh-e2e | image、full | DinD 真装主机（镜像按 ID 预载，安装包经 HTTPS + sha256 提供）与自动安装 Docker。镜像同 smoke-local 用本地频道（`PFXsshchan:test`，DinD 里的容器经宿主地址取 V），安装包是同一 `package-installer.sh` 对这个镜像的 docker save 打的测试包（save 先经快照的 `oci-fixup.mjs` 补齐 index.json，预载进 DinD 的也一样：Kiri 的 save 不带，DinD 的 Docker 29 会按自己合成的 digest 载入；与发布安装包只差 `image.json` 的 base，步骤里核对）；`real.ts` 核对装好的主机跑的 Bundle = 本版本（`EXPECT_BUNDLE`）；主机一律以 HTTPS 安装（添加对话框的默认；dev.31 HTTPS-HOST 起非回环地址只能用 HTTPS，Caddy 镜像在第一次安装前由 `W/caddy` 的存档预载）：经同一 SSH 取回 Caddy 内部 CA，登录只信任这张 CA、按 IP 不发 SNI，直接连接时再取一次。两个冒烟用 Node 24 自带的去类型运行（不再带 `--experimental-transform-types`）。需要先跑过 smoke-local（`W/testchan`）。 | `L/ssh-e2e-*.log` |
| drill | image、full | arm64（QEMU）：msmoke prepare、revert（在线与离线）。 | `L/drill-*.log` |
| smoke-bundle | bundle、image、full | 本次 amd64 真实签名信封与 ZIP（不重签）放进本地分发频道副本，dev 公钥的 channel.json 挂到镜像上：`msmoke.py channel-upgrade`：现有无种子镜像（image/full 用本次的，其余用上次镜像发布的；它的 `stage0` 必须是 `STAGE0`）空卷首启直接下载、验签、运行本版本。不重签、不读私钥。 | `L/smoke-bundle-seedless.log` | `L/smoke-<arch>.log`、`W/smoke-shots/<arch>/legacy-image.png` |
| android-smoke | app、full | 本版本有 APK（`artifacts/android/<版本>/android.json`）才跑，否则直接 0。源码：`android-src.tar.gz`（`android-pin.sh` 第 4 个参数存档），否则 `ANDROID_SMOKE_SRC`，否则冻结提交的 `apps/android` → `W/android-src`；离线构建 arm64 `debug` 与 x86_64 `redroid`；`android-smoke.py same-source`：重建的 arm64 APK 必须就是发布 APK（逐字节，或只有签名块不同），x86_64 构建的 versionName/versionCode/证书必须与发布 APK 相同。然后起**全新** Redroid（`pf286-smoke-redroid-<tag>`：自己的网络与 /data 卷，结束即删），用本次 Bundle 的 station 与 web 组件当主机（app 计划没有 Bundle：用镜像目录里验过签的频道上线 Bundle），两遍（各自全新安装、全新主机状态）：x86_64 构建（原生），再跑发布文件本身（钉住的 Redroid 镜像有 arm64 原生桥 libnb.so，经二进制翻译，不等于真 arm64 手机；设备没有 arm64-v8a 时 WARN 跳过）。每遍：安装后先 `pm grant` 通知权限（开着告警的全新安装首次启动会弹系统授权框，挡住主机列表）、冷启动、主机列表、手动填写 → 明文确认 → 主机页面经壳加载（已登录、`data-shell=android`、应用外壳渲染、无致命启动标记）、壳存了凭据；主机撤销设备 → 冷启动时壳提示「已被主机移除」、删掉 `cred-*`、列表标「已被移除」；logcat 无崩溃/ANR、无主机密钥。预算 10 分钟（`ANDROID_SMOKE_BUDGET`，实测约 95 s）。 | `W/android-smoke/out/{result.json,shots/<遍>/,logcat-*.txt,station-*.log,ui-*.xml}`、`L/android-smoke*.log` |
| knob-audit | 四种（full 缺制品即失败，其余按产出跳过） | `lib/knob-audit.py` + `lib/knobs.tsv`（每个测试开关：名字、种类、class bypass/trust/test/debug/build、可达方式、读它的文件）。① 清单：冻结快照（`apps/` 与 TS pf 的 `packages/`）+ Android 源码 + V/ios 里产品代码读的测试开关（测试意味的环境变量名、intent extra、test-only 注释、`BuildConfig.DEBUG`、`#if DEBUG`）必须全部登记，否则停。② 两个主机镜像的 inspect、发布的镜像 tar（base/amd64、base/arm64；Mac 包自 dev.31 不带镜像；bundle/full 还有 aihub/amd64、aihub/arm64）：Env/Entrypoint/Cmd 不设任何开关。③ 安装包的 compose.linux.yaml、Caddyfile、install-workstation.sh、segfetch.sh，Mac 包的 `kiri/start.mjs`，镜像入口脚本：不设也不传（文件只能读自己的开关）。④ Bundle 的 pf（`bin/pf`，无扩展名的 node 脚本）、web、station 组件与 Mac 应用 out/：无测试文件、无测试挂钩名、无未登记开关名。⑤ 发布 APK：打印调试状态（现在是 debuggable 的 debug 构建），只有「能绕过签名/sha/TLS 校验且其他 App 可触发」的挂钩、额外信任的 CA（user、内嵌、debuggable 下的 debug-overrides）或非 arm64 构建才失败；其他 App 可触发的调试挂钩记 WARN；清单声明但未导出的组件（及只经它读的裸 extra）报「在包里，未导出」（不再误报「不在包里」）。 | `W/knob-audit/report.txt` |
| stage | 四种 | 由本次制品按发布类型写 `W/channel-input/items.json`（bundle：bundle-envelope ×2、aihub ×2（存档＋部署包，条目写 arch，`common.sh` 的 `aihub_items`）；app：mac-app + android-apk；image：base ×2（amd64、arm64，条目写 arch）、deps、installer、key、mac-app；full：全部；base/installer/mac 带 `stage0`、`security`，base 不再有 `seedBundle`；android-apk 只随 app/full，且 `artifacts/android/<版本>/android.json` 存在、带源码存档时），`stage.mjs build --site-builder site/build.mjs`：一个进程签全部新信封，用本次 mac 信封与 android 信封（本次没有 APK 时用线上的）build 主页并一起上传，不再手工两遍。主页里还有 build.mjs 从同一提交的 `migrate-v02/` 打出的导出 skill `export-v02/<sha256>.tar`（`kit.mjs`；本次主机「数据迁移」提示词里的地址与 sha256 就是它），发布后不删。 | `W/channel/` |
| rehearse | 两种 | 镜像目录的副本（探针硬链接成功才 `cp -al`，跨文件系统或跨挂载点则完整复制）上完整 promote、验签、修剪 dry-run、回退演练。 | `W/channel/rehearse/` |
| publish-vm | 两种 | VM 快照（容量前置：剩余 ≥ 2×上传量＋1 GiB）→ rsync → promote → 公网后检查（失败 revert，exit 10）→ 镜像目录同步 → release、rc、dev 上刷新开发者名单（`vm/refresh-dev-list.sh`；失败本步失败、发布不回退，续跑 publish-vm 只重试刷新）。 | `W/channel/vm-*.json`、`mirror/snapshots/<run>.json` |
| prune-vm | 两种 | VM 与镜像目录删除清单一致、与独立算出的保留集合不相交，再按清单 sha256 修剪。保留规则每个系列一样（最新 5 个、上线、上一个上线，加被保留清单引用的文件）；base/arm64（dev.31 起）与 base/amd64 同规则，没有 latest 固定地址。 | `W/channel/*prune*.json` |
| docker-restore | 两种 | 清理本次前缀的容器、卷、网络、仓库名以前缀开头的测试镜像、本次 builder；与基线对比，在用容器不得被重启。 | `W/final-*.txt` |
| gates | 四种 | 六道安全门（RELFLOW A），对 stage 上传的字节（`W/channel/upload`）：① `lib/gates/secret-scan.py` 自测后扫签名私钥（只走 stdin，`scan_with_key`）与通用密钥，嵌套压缩包 8 层，白名单 `lib/gates/secret-allow.tsv`（按命中字节的 sha256），缓存 `STATE_DIR/scan-cache`（键 = 内容 sha256 + 扫描器自身 sha256 + 公钥 SPKI sha256，按压缩包与叶子），全零窗口与全零 64 KiB 块跳过；② 线上公钥 = DIST_PUBKEY、全部信封验签（`lib/gates/envelopes.mjs`）、两个主机镜像（base/amd64、base/arm64）/app.asar/install-mac.sh 内嵌公钥、Mac 应用不带镜像、上传里每个 aihub 信封的存档与部署包字节、imageId、manifestDigest，镜像里的 /aihub 与同次上传同架构 Bundle 的 station/aihub/aihub 是同一份字节（`--upload`，polyforge#302）（`lib/gates/trust-chain.py`）；③ knob-audit 步骤为 0 且报告无 FAIL；④ 上传了 APK 时 `android/e2e/check_apk_hooks.py`；⑤ `vm/vm-check.sh`（只读）；⑥ 上传了镜像时无种子（stage0、无 seed、标签）。任何 FAIL 停下。dev.27 的上传：冷缓存约 70 秒，缓存命中约 1 秒。 | `W/gates/report.txt`、`W/gates/secret-hits.tsv` |
| secret-scan | 两种 | 日志、脚本、制品（组件 ZIP、Mac ZIP、安装包、zstd 主机镜像）里找私钥、token、密码，只列文件名。 | `L/steps/*-secret-scan.log` |
| handoff | 两种 | BUILD-INFO 与 handoff.md；全部为 0 时更新发布状态。 | `W/handoff.md`、`state/` |

## 硬约束写在哪里

- **凭据与本机环境不在 kit 里**（owner 12-03，kit 随 dev.29 进 monorepo）：私钥与公钥路径、VM 地址与发布账号及其密钥、root 密钥、镜像目录、发布数据目录、状态目录、scratch、两个 origin（DL、SITE）都在仓库外的发布配置里（见「发布配置」），发布的就是 kit 所在 checkout 的 HEAD（`lib/common.sh` 的 `REPO`，见「发布 worktree」）；`test/run-tests.sh` 有一条检查 kit 代码里不再出现这些具体值。
- **私钥**：只有这些读者，都只经 stdin 或管道。
  - 签名：`sign_bundle`（lib/common.sh）把它作为 stdin 交给 package.mjs，不进 argv、环境、副本或日志；xtrace 打开时拒绝签名。
  - 安全门 gates 的门 1：`scan_with_key` 把 `DIST_KEY`（dev 即签名私钥）作为 stdin 交给 `lib/gates/secret-scan.py`，公钥由 openssl 从管道导出，`--expect-key-id` 核对是这一把；命中只输出类别、路径和匹配字节的 sha256 前 16 位。
  - secret-scan（owner 已同意）：私钥正文只经管道（进程替换 `<(...)`）交给 `grep -F` 当匹配模式，不落盘、不打印内容。日志和脚本用 `grep -rlF`，只列命中的文件名；制品流（`unzip -p`、`tar -O`）用 `grep -cF` 读到底只取计数（`-l`/`-q` 会提前退出，让上游 SIGPIPE，在 pipefail 下反而漏报），脚本只打印命中的制品名。
- **旧频道退役**（polyforge#337）：发布不写、不读 `/bundle/dev`、`/bundle/dev2`，preflight 不在线核对，baseline 不要求 pf286-dev-bundle-http 在运行；发布数据目录的 `public/`、`Caddyfile` 不再有读者。
- **不同号覆盖**：preflight 要求新版本严格新于频道（镜像目录）的全部上线系列；镜像 tag 已存在就拒绝；分发频道由 pf-channel 保证（不可变文件 link(2) 放入、ledger 不可覆盖）。
- **在用容器**：只清理本次运行前缀 `pf286-<version_tag>-`（如 `pf286-rc4-`、`pf286-rc5dev1-`、`pf286-v0-3-0-`）的资源，`cleanup_prefix` 拒绝其他前缀，也从不删 pf286-dev-bundle-http（旧频道的服务器，若某台机器还在跑）。buildx 只用本次自己建、自己删的 `pf286-devN-builder`，不碰已有 builder。docker-restore 会用 StartedAt 证明在用容器都没被重启。
- **冒烟失败不发布**：所有冒烟、stage、rehearse 都排在发布步骤 publish-vm 之前，失败即停；handoff 会写明频道没动。
- **测试频道不用正式密钥**：msmoke.py、对外访问 e2e 的测试频道用运行内生成的一次性 Ed25519 密钥（`W/testchan/secrets`，步骤结束即删）；dev 私钥不签任何测试包或坏包。
- **Docker 基线**：每个冒烟步骤开始和退出时都会清理自己的前缀；docker-restore 在全部发布之后对比基线。
- **测试不接管道**：每项输出都写进独立日志，只看退出码。重任务都在 `flock /tmp/pf286-release-heavy.lock` 下跑，整次发布还持有 `/tmp/pf286-dev-release.lock`。

## 对外访问 e2e（smoke-local 的 tailscale 模式）

`lib/smoke/tailscale-e2e.py` 驱动真实主机的 `/api/host/remote`，不碰真实 Tailscale 账号。

- **拓扑**：一个 Docker 网络 `PFX tse2e-net`，除 `-stage` 外的容器都用本版本 amd64 镜像派生的测试镜像（`PFXtchan-testkey`），不拉别的镜像。镜像里没有解释器：`-front` 跑 `--node`（步骤传 Bundle 的 `runtime/bin/node`，复制进工作目录再挂载）。
  - `-hs`：Headscale，TLS :443（测试 CA），内嵌 DERP，不用外部 DERP 表；用户 owner 和 other。
  - `-host`：按 Linux 安装器的方式起主机（`--privileged --user 0:0`、`PF_STATION_USER=0:0`：rc.1 起主机只用 root，polyforge#321；入口以 root 起容器引擎闸门，HOME 的绑定不是这项 e2e 要测的），主 origin 是 HTTPS（`PF_STATION_ORIGIN=https://PFX tse2e-front`，与 Linux 主机一样：dev.31 起发布在回环以外的主机只走 HTTPS），再加站点的测试开关 `PF_STATION_TAILSCALE_PKGS`（镜像副本，签名照常用钉住的根公钥校验）、`PF_STATION_TAILSCALE_LOGIN_SERVER`、`PF_STATION_TAILSCALE_SERVE=http`。
  - `-front`：主机的 HTTPS 前端，扮演 `Caddyfile.linux` 里 Caddy 的角色：测试镜像里挂进来的 Node 在 :443 终结 TLS（测试 CA 签的 `-front` 证书），原样转发 Host 和 Origin 到 `-host:30141`，主机服务不在时回 502；发布到本机回环，脚本信任测试 CA 经它访问主 origin。
  - `-stage`：`msmoke.py prepare` 的本地测试频道（新格式，`/good/channels/test`），由钉住的 Caddy（与 msmoke 的频道同一个镜像）提供：本版本 Bundle 作为 V.1，一次性密钥签名；主机用 `channel.json` 换成同一密钥的测试镜像，所以 Bundle 升级是 stage 0 真实的试运行。
  - `-phone-a`、`-phone-b`：用户态 tailscaled，分别以 owner、other 用 preauth key 入网，SOCKS5 发布到本机回环。
- **断言**（每项一行 PASS/FAIL，第一个 FAIL 即停）：
  1. enable：先放一个改坏的 tarball 签名，必须 verify-failed；换回真签名后安装、waiting-login、Headscale 批准登录链接、connected 且有地址；tailscaled 是 uid 0，`/var/lib/tailscale` 不存在；
  2. phone-a 经 tailnet 名：用主机密钥登录（Cookie 属性）、SSE 首帧与终端输出事件都 < 1 s、同源写 200、四种跨源写 403；phone-b（另一个 Tailscale 登录，含伪造 `Tailscale-User-Login`）403；
  3. allowTailnet 打开后 phone-b 能到登录页，关回去又 403；
  4. 主机页经 HTTPS（主 origin，过 `-front`）调 `/api/host/update` 升级主机：upgraded；tailscaled 随切换重启（M-design Q4，前后各一个进程）；切换期间 HTTPS 页和经 tailnet 轮询的 phone-a 都没有 401/403（前端的 502、tailnet 名带 Retry-After 的 503 允许），升级后两边都仍登录、新 SSE 首帧 < 1 s；tailnet origin 仍能过闸门到达该路由（不带版本的 POST 由路由自己回 400）。登录时主 origin 的 Cookie 带 `Secure`；
  5. kill -9 tailscaled：启动器拉起新进程，phone-a 重新连上；
  6. disable：tailnet 名被拒（手机连不上、站点对该 Host 403），登录与地址保留；再 enable 不需要登录；logout 后 GET 不再有地址和登录，再 enable 要完整登录；
  7. 每次连上后读 serve 配置：代理到 ingress，没有 AllowFunnel。
- **秘密**：主机密码、preauth key、TLS 与签名私钥都是 `W/tse2e/secrets`（0700）下的 0600 文件，不进 argv、不打印（输出脱敏），结束即删。
- **耗时与退出码**：本机实测约 50 s；全部通过 exit 0，否则 1，最后一行 `RESULT PASS|FAIL`。单独跑：`python3 -I lib/smoke/tailscale-e2e.py --image … --testchan W/testchan --mirror deps/tailscale-e2e/mirror --headscale deps/tailscale-e2e/headscale/headscale_0.29.8_linux_amd64 --work <W 下的空目录> --prefix pf286-devN-tse2e`；`--self-test` 只测纯函数（run-tests.sh 会跑）。
- **只在 full 跑**：功能在新镜像的启动器里，bundle 发布沿用上次 full 的镜像，结论不变。

## 分发频道（dl.polyforge.silgrid.ai，S1）

自建分发频道的发布步骤（分发方案 v2 §4；v1 §4.1–§4.2）。迁移版 M 起它们在 bundle/full 计划里（`smoke-*` 之后、`docker-restore` 之前），频道由 `--channel` 给出：`release`、`rc`、`dev`（`common.sh` 的 `PUBLIC_CHANNELS`；pf-channel 的 `CHANNELS` 与 stage.mjs 的 `CHANNELS` 另加 `test`），都在 VM 的 `/srv/polyforge/dl/channels/<频道>/`，同一个 Caddy `dl` 站点块服务，`latest` 固定地址三个频道都有（`files/dl-block.caddy`，`common.sh` 的 `latest_alias`），test 没有。签名的密钥名对三个公开频道都是 `dev`（`dist_key_name`；key id `DEV_KEY_ID`，主机镜像 channel.json 钉它，root 是 `/channels/<频道>`，`write_channel_json`），公钥只有一份 `dl/keys/dev.pem`。VM kit 在 `vm/`（`vm/PROVISION.md`）。

系列：`bundle/{arm64,amd64}`、`base/amd64`（Linux 主机镜像，安装包钉住）、`base/arm64`（dev.31 MACSPLIT 起：Mac 主机镜像，Mac 应用不再自带、首次启动与「升级镜像」从这里下载并验签；没有 latest 固定地址）、`aihub/amd64`、`aihub/arm64`（rc.1 起：共享 AIHub 的镜像存档与部署包，见下；没有 latest 固定地址）、`installer`、`mac`、`android`。**dev.31 起 pf-channel 认识 base/arm64**：VM 上的 pf-channel 是旧的就拒收这个系列，所以第一次发 dev.31 前先用 `vm/provision.sh` 重装 VM 上的 pf-channel、pf-channel-ssh，并装上每日自检 pf-vm-selfcheck 与它的 timer（preflight 与 publish-vm 的 sha256 比对在重装前会停下，提示语写明先跑 provision；`common.sh` 的 `vm_helpers_current`）。publish-vm 另要求 VM 剩余 ≥ 2×上传量＋1 GiB（status 的 `disk_free_bytes`）。**rc.1 起 pf-channel 认识 aihub/amd64、aihub/arm64**（polyforge#302）：同样要先重装；频道里有了这两个系列以后，不能再把 VM 上的 pf-channel 换回旧版（旧版的 `status --verify` 与 promote 拒收这些路径；要退回，先修剪掉 aihub 系列，`vm/PROVISION.md`）。一个 aihub 信封（kind `aihub`、platform `linux/<arch>`）写镜像存档 `polyforge-aihub-<v>-<arch>.tar.zst` 的 `file/size/sha256`、`imageId`、`manifestDigest`、镜像里 aihub 程序的 `aihub.sha256`，和同目录部署包 `deploy: {file: polyforge-aihub-deploy-<v>.tar.gz, size, sha256}`；stage.mjs 的条目 `{kind: aihub, arch, file, deploy, payload: {imageId, manifestDigest, aihub: {sha256}}}` 核对文件名与这三个字段，`deploy` 由 stage 写。保留规则同 base。

| 步骤 | 做什么 | 产物 |
|---|---|---|
| stage（`--site-only`：见「只发主页」） | 发布运行里由本次制品写 `W/channel-input/items.json`（其他调用者自己写，格式见 `vm/lib/stage.mjs` 头部；`bundle-envelope` 是 package.mjs 签好的信封，原样上传），组装 payload，**一个进程签全部新信封**（`envelope.mjs`，私钥只走 stdin），再用 `DIST_PUBKEY` 逐个验签；`--site-builder` build 主页并加进同一次上传（release、rc、dev 各取本次上传或镜像目录线上的 mac 与 android 信封，主区是 rc；每个有 mac 信封的频道一份 `install-mac-<频道>.sh`，`install-mac.sh` = rc 的；test 频道的主页只有 test，`V/site/README.md`），镜像目录里 pf-channel 发布过、这次主页不再生成的 site 文件列进 PROMOTE.json 的 `remove` 与 plan.json 的 `site.remove`（dev.31 起，promote 最后删除；stage 日志与 rehearse 的 dry-run 都列出）。镜像目录里已有的同名不同字节、或系列线上版本不早于本版本时拒绝 | `W/channel/{run, upload/PROMOTE.json, upload/files/…, payloads/, plan.json}` |
| rehearse | 镜像目录的副本上（`common.sh` 的 `can_hardlink`：从镜像目录往运行目录试链一个文件，成了才硬链接，否则完整复制——同一 st_dev 的两个挂载点之间 link() 也是 EXDEV），用 VM 上同一个 `pf-channel` 完整 promote；指针等于 stage、全部信封验签且引用可解析、修剪 dry-run 与独立算出的保留集合不相交、`revert --snapshot` 能回到 promote 前。选本地目录而不是容器：决定发布什么的都在这里逐字节跑；sshd、rrsync、Caddy、TLS 由 vm-check 和 publish-vm 的公网后检查覆盖 | `W/channel/rehearse/*.json` |
| publish-vm | VM `status --json --verify` → `vm-before.json`；断言 VM 的两个 helper 与 kit 同 sha256、无锁、ledger `+a`、磁盘 < 85% 且剩余 ≥ 2×上传量＋1 GiB（status 的 `disk_free_bytes`，`common.sh` 的 `vm_room`；dev.31 起）、VM 与镜像目录一致 → rsync 到 `incoming/<run>/` → promote（dry-run 覆盖的路径和字节须与 rehearse 相同）→ 公网 HTTPS 后检查（新指针与 stage 逐字节相同并验签、新文件 sha256）→ 镜像目录同样 promote、再核对一致 → 写 `W/channel/published`（run 与 plan.json 的 sha256）→ 频道是 release、rc、dev 时跑一次 `vm/refresh-dev-list.sh`（公开 AIHub 上 polyforge 项目成员的 key 摘要 → VM 的 `/etc/polyforge/site/dev-channel-hashes`，`vm/PROVISION.md` 的 Developer list）。promote 被拒 exit 1（VM 未动）；之后任何失败都 `revert --snapshot vm-before.json`，exit 10；名单刷新不在此列：它失败 exit 1、发布不回退：修好后 `--resume publish-vm`，标记相符就只重试刷新 | `W/channel/vm-*.json`、`post-check.txt`、`mirror/snapshots/<run>.json` |
| prune-vm | VM 与镜像目录的 dry-run 删除清单相同、与 `stage.mjs retain` 的保留集合不相交、两边算出的保留版本相同 → `prune --confirm <清单 sha256>`（VM，再镜像目录）→ 已删路径 HTTPS 404、上线指针 200 | `W/channel/*prune*.json`、`retain.json` |

**硬约束**：

- **VM 永远见不到私钥**：签名只在开发机，`sign_channel`（lib/common.sh）把 `DIST_KEY` 作为 stdin 交给 stage.mjs，不进 argv、环境、副本或日志；xtrace 打开时拒绝。VM 上只有 Caddy 自己的 TLS/ACME 密钥；VM 不验签，验签在开发机（stage 之后、rehearse、公网后检查、vm-check）。`test` 频道不得用正式密钥（`dist_check`：公钥不得等于 `keys/public.pem`，stage 又用给出的公钥验每个信封）。
- **ledger 不可变**：`/srv/polyforge/ledger.tsv` 是 `chattr +a`，pf-channel 只以 O_APPEND 打开；修剪和清理也只追加行。任何文件名只要 ledger 记过（哪怕已修剪），就不能以别的字节再发。
- **不覆盖**：不可变文件用 `link(2)` 放入，已存在即拒绝整次 promote；上线指针只能指向严格更新的版本（revert 除外）。
- **破坏性操作都要 `--confirm`**：`promote --confirm <版本>`、`prune --confirm <删除清单 sha256>`、`revert --confirm <快照 sha256 | 版本>`、`purge-test --confirm test`。
- **只发布 `DIST_CHANNEL`**：没有默认值；不设就拒绝。
- **镜像目录是真源**：`$PF_RELEASE_MIRROR/`（tasks 目录，不受 sessions 14 天保留期影响）：`root/` 与 VM 的 `/srv/polyforge` 同布局、由同一个 pf-channel 写；`snapshots/<run>.json` 是每次发布前的 VM 快照（以后 `revert --snapshot` 的目标）。每次发布前后都核对 VM 与它一致。

变量（lib/common.sh，值来自发布配置）：`VM_IP`、`DL_ORIGIN`、`SITE_ORIGIN`、`PUB_USER`（发布账号，强制命令）、`PUB_SSH_KEY`、`MIRROR`、`DIST_CHANNEL`/`DIST_KEY`/`DIST_PUBKEY`/`DIST_KEY_NAME`、`DIST_MAX_DISK_PCT`。

手工操作（都经发布账号的强制命令）：

```bash
. $R/lib/common.sh
pub_ssh status --json --verify                     # VM 现状
pub_ssh ledger                                     # ledger 原文
snap=$MIRROR/snapshots/<run>.json                  # 回到某次发布之前（VM 与镜像目录都要做）
pub_ssh revert rc --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
pfc_at "$MIRROR_ROOT" revert rc --snapshot - --confirm "$(sha256sum < "$snap" | cut -d ' ' -f1)" < "$snap"
pub_ssh revert rc mac --to-version 0.3.0-rc.4 --confirm 0.3.0-rc.4   # 只停发一个系列（镜像目录同样做）
```

S1 的真机证明：`vm/channel-e2e.sh`（test 频道、一次性密钥，约 1 分钟）。本地测试：`test/channel/`（pf-channel 单元测试、强制命令允许/拒绝清单、四个步骤对 fake VM 的流水线），由 `test/run-tests.sh` 调用。

## 发布配置（仓库外，RELFLOW）

kit 的代码里没有凭据和本机环境的具体值；它们在一个文件里，由 `lib/config.sh` 读：

- 位置：`$PF_RELEASE_CONFIG`，默认 `${XDG_CONFIG_HOME:-~/.config}/polyforge-release/release.env`。理由：按用户、在家目录，不在 workspace 和任何 checkout 里（kit 进 monorepo 后也不会被提交），是 XDG 给工具配置的位置；要多套配置时用 `PF_RELEASE_CONFIG` 指过去。
- 模板：`config/release.env.example`（只有 `<…>` 占位符，照抄会报占位符错误）。`install -D -m 600 config/release.env.example ~/.config/polyforge-release/release.env`，再逐行填。
- 格式：`KEY=value`，`#` 注释；值按字面（不展开 `$`、反引号；去一层引号；开头的 `~/` 换成 `$HOME/`）。未知键、重复键、缺必需键、占位符、路径不是绝对路径、origin 带路径、文件组或他人可写，都一次列出全部问题并停下。
- 必需：`PF_RELEASE_SIGNING_KEY`、`PF_RELEASE_PUBLIC_KEY`、`PF_RELEASE_DATA_DIR`（artifacts/、deps/、gate-records/）、`PF_RELEASE_MIRROR`、`PF_RELEASE_STATE_DIR`、`PF_RELEASE_SCRATCH`（sessions/、raw/）、`PF_RELEASE_DL_ORIGIN`、`PF_RELEASE_SITE_ORIGIN`、`PF_RELEASE_VM_HOST`、`PF_RELEASE_VM_PUB_USER`、`PF_RELEASE_VM_PUB_KEY`。可选：`PF_RELEASE_VM_ROOT_KEY`、`PF_RELEASE_VM_HOSTKEY`、`PF_RELEASE_VM_SSH_ALLOW_FROM`（只有 `vm/provision.sh` 用）、`PF_RELEASE_ANDROID_ENV`（android-smoke）；开发者名单（`vm/refresh-dev-list.sh`，publish-vm 在 release、rc、dev 上发布后调用，`vm/PROVISION.md` 的 Developer list）用 `PF_RELEASE_VM_DEVLIST_KEY`（只能替换名单的 ssh 私钥的路径，provision 也要它：没有就生成、把公钥装到 VM）、`PF_RELEASE_AIHUB_ORIGIN`（公开 AIHub 的 http(s)://主机[:端口]）、`PF_RELEASE_AIHUB_ADMIN_KEY`（admin api key 所在文件的绝对路径，文件 0600；只经 curl 的 stdin 作请求头发出，不打印）。`PF_RELEASE_LEGACY_ORIGIN`（退役的旧频道）照收不报错、不读进变量：同一份配置还给 dev.31 的发布工具用（它要求这一键）；dev.31 回退窗口关闭后删掉 `lib/config.sh` 的 `RELEASE_CONFIG_IGNORED`。
- 原有的环境变量覆盖照旧优先：`RELEASE_STATE_DIR`、`RELEASE_SESSIONS`、`RELEASE_RAW`、`RELEASE_ARTIFACTS`、`RELEASE_RUN_LOCK`、`RELEASE_HEAVY_LOCK`、`RELEASE_GATE_RECORDS`、`MIRROR`、`PUB_SSH_KEY`、`DIST_*`。
- 单元测试自己写一份配置（`$T/release.env`）：只从本机配置取只读的公钥、发布数据目录和两个 origin，私钥、VM、发布账号、镜像目录、状态目录都是假的；门禁记录与重任务锁也用临时目录。另外只把 VM 地址、发布账号、发布私钥的文件名、允许连接的地址读出来当 grep 的模式（plan-repo §9 P2 的防泄漏检查，kit 里包括文档都不得出现），不连接、不打印。

## 冻结前检查（precheck.sh）

`precheck.sh [--product-root V] [--client-out DIR] [--work DIR] [--ui-host ORIGIN --ui-session ID --ui-version V < 密码]`（V 默认本 checkout 的 `apps/`）：在冻结之前对 V 跑 kit 自己的检查，所有项都跑完再一起报，只读 V，只写 `--work`（默认 `SCRATCH/sessions/<UTC>-286-precheck-<hex>`），报告 `report.txt`：

1. verify-mac 静态：`lib/smoke/verify-mac.py --static`（发布时 mac 步骤用的同一个 `client_build_checks`）对 V 的客户端构建；构建比 `client/src` 旧就判为过期（先 `npm run build`）。
2. 界面字面量：`lib/smoke/ui-literals.py`，ui-check.mjs 要找的每个按钮名、标题、文字都得在 `client/src` 里作为完整字符串或文本节点出现（dev.27 的「主机版本」→「Bundle 版本」、「当前版本」→「Bundle 版本」这类改名会在这里一次列出）。
3. 开关清单：`lib/knob-audit.py inventory`，新的测试开关没登记就失败。
4. 冒烟与门禁脚本的语法、扫描器自测。
5. 给了 `--ui-host` 时：ui-check.mjs 以 keep-going 对一台运行中的本地主机跑（需要冒烟的种子数据；在主机所在的网络命名空间里跑）。
6. 页面禁用字样：`client` 的 `npm run build:web` 到 `--work/web`（依赖是 checkout 根的 `npm ci`），再用 bundle-check 的同一个扫描（`page_text_scan`：「工作站」「客户端」「randomUUID」不得出现在页面 JS 里）。
7. 迁移导出器登记：bundle-check 的同一个检查（`exporter_registered`），对 `STATE_DIR/last-release.env` 记的上次发布。

本地门禁的 G8（`tools/gate/lib/g8.sh`）在 HEAD 的归档快照上跑它（`--product-root` 指向快照，客户端在快照里构建）。

## 本地门禁的记录与签名结果

完整验证只在本地门禁（`tools/gate/gate.sh`，说明在 `tools/gate/README.md`）跑；GitHub CI 不跑测试。门禁的 G8 把 HEAD `git archive` 成快照，照 deps 步骤装依赖（`snapshot_deps`：根 `npm ci`、electron 链接与二进制），跑 verify 的 14 项——命令只定义在 `lib/verify-items.sh` 一处，verify 步骤和门禁用的是同一份。门禁每次完整运行都写一份记录 `GATE_RECORDS/<提交>.txt`（默认发布数据目录下的 `gate-records/`，`RELEASE_GATE_RECORDS` 可改），并用发版签名私钥签一份结果 `<提交>.result`；preflight 要求冻结的提交有有效的签名结果。

**批次的顺序**：拼接升级说明片段的提交 F（`go run ./tools/fragments assemble`）→ 在 F 的干净 worktree 里 `tools/gate/gate.sh --release`（全部 0，签名）→ 推送 F → `tools/gate/post.sh F`（结果贴到提交上，CI 的 `gate-verify` 据此变绿）→ `dev-release.sh`。发版只认本地的签名结果，不等 CI。

记录里与发布有关的：

- 指纹：`commit`，然后是工具链指纹 `lock`（根 `package-lock.json` 的 sha256）、`node`、`npm`、`go`（`go version`）、`playwright`（装上的 playwright-core 版本与 `PLAYWRIGHT_BROWSERS_PATH` 下的浏览器目录），再接环境行 `env.umask`、`env.user`、`env.home`、`env.engine`、`env.tool.<名>`（`workflows/_shared/scripts/env-fingerprint` 按仓库 `.polyforge/verify-scope.conf` 的 `env_tool=` 输出，develop 车道的 verification 用的也是它）。**工具链指纹只在 `lib/toolchain-fingerprint.sh` 定义一次**（不读发布配置，任何 checkout 都能跑），门禁的组指纹也用它；
- 环境设定：kit 的 umask 取自同一份声明的 `env_umask=`（`lib/env-settings.sh`，dev-release.sh、precheck.sh、run-check.sh 开头引入；没声明或写错就停下），门禁也引入它，于是门禁记录和发布 verify 在同一 umask 下产生；PATH、HOME、用户不同的话环境行不同，记录就不复用；
- `recorded`、`work`、`release`、每组一行 `group`，以及每项一行 `item <组.项> <退出码> <日志路径> <来源>`（来源 `run`，或复用的那份记录）；verify 的 14 项是 `G8.<名字>`（`common.sh` 的 `GATE_VERIFY_GROUP`）。

### 按项复用（verify 与门禁的 G8 都这样）

一项可以复用另一提交 A 的记录（`GATE_RECORDS/*.txt`，按 `recorded` 新的在前找），三个条件都要满足：

1. A 的工具链指纹与环境行与本次相同（本次 = 冻结快照装好依赖后的，门禁是归档装好后的；加环境行以前写的记录没有 env 行，一律不复用）；
2. 该项在 A 的退出码是 0（失败过的项一律重跑）；
3. `git diff --no-renames --name-only A 本次` 里的每个文件都不是该项的输入（挪动的文件两个路径都算）。

**输入**写在 `lib/verify-items.sh` 里紧挨每项命令的 `inputs` 上（glob，`*` 跨目录）：产品路径＋它自己的测试文件＋它调用的 kit 文件；`--not` 后面是只属于别的项的测试文件（那一项的命令跑它，没有别的文件 import 它）。每项都另带 `verify-items.sh`、`common.sh`（命令与 runner）、根 `package.json` 与锁文件。根脚本也跑其中几项，所以 `tools/test-station.sh` 算 station 六项的输入，`tools/netns-run.sh` 算经它跑的 test-browser、test-e2e-workstation、kiri-bundle、channel、migrate、site 的输入（GATESPEED）。依据（grep 核对，dev.31 RELTOOLS；rc.1 GATESPEED 补了测试读到的仓库其他位置，并由守护用例钉住，见下）：

- 客户端 6 项读 `apps/client/`、`@polyforge/*`（`packages/`）、它测试里 import 的 `apps/workstation/service/` 模块及这些模块 import 的导出 skill 构建（`migrate-v02/kit.mjs` 与它打包的 `export-v02.mjs`、`skills/export-v02/`）、`tsconfig.base.json`；test-unit 另读 `apps/brand/`、安卓的 `ic_launcher.xml`、主页的 `favicon.svg`（brand-icon）、`apps/workstation/boot/` 与 `launcher/`（bundle-update-reasons 跑它们）、`install-workstation.sh`、`kiri/start.mjs`；test-browser 另读 `apps/brand/`、安卓外壳的 `ShellPolicy.kt`、iOS 的 `Bridge.swift`（android-shim、ios-shim 与两个 spec 照它们模拟外壳）；fixture 与 e2e 还读仓库的 `workflows/`、`skills/`（typecheck 不读这两个）；e2e、test-local 另读 `apps/workstation/`（e2e 从源码起主机服务；test-local 的 `run-desktop-smoke.sh` 复制 `apps/workstation`）；desktop、local 另读 `lib/run-desktop-smoke.sh`。测试文件各归一项：`*.test.ts` → test-unit（也是 typecheck 的输入，tsconfig 含 test/），`*.spec.ts` 与 `playwright.config.ts` → test-browser（`playwright.config.ts` 也是 test-unit 的输入：playwright-slots 读它的 `SLOT_PORTS`），`workstation-e2e.mjs`、`desktop-smoke.mjs`、`local-workstation{,-update}-smoke.mjs` 各归 e2e、desktop、local（`.mjs` 不在 tsc 里）；
- service 两项读 `apps/workstation/service/`、`packages/`、`apps/client/src/`（测试 import 共享契约等）及它 import 的导出 skill 构建（同上）；service-test 另读 `workflows/`（station-engine 测试）、`skills/`、仓库的 `test/fixtures/transcripts/`（adapter 测试回放的录制）；
- kiri-bundle 读整个 `apps/workstation/`（bundle 打包 service、launcher）、`packages/`、`workflows/`、`skills/`；boot ↔ launcher ↔ channel 互相 import，launcher 与 boot 的测试另读 `cmd/bootloader`、`internal/bootloader`、`go.mod`（构建真的 stage 0 与 engine gate）和 `bundle/station-src.ts`（fixtures 放进假 release）；migrate 读 `migrate-v02/`、它的 harness 测试引到的 service 模块、`apps/client/src/`、`packages/`；site 读 `apps/site/` 与 `channel/`（build.mjs 内联 segfetch.sh、用 envelope.mjs），以及导出 skill 构建（build.mjs 用 `migrate-v02/kit.mjs` 把 `export-v02.mjs` 与 `skills/export-v02/` 打成主页的 `export-v02/<sha256>.tar`），它的测试还读 `apps/brand/icon-master.svg`（页面强调色）、首页链到的 `docs/` 标题，以及 `tools/release/vm/lib/stage.mjs` 和 `tools/release/vm/files/Caddyfile.tmpl`（VM 发布主页及路由规则）。
- **守护用例**（`test/inputs-reach.mjs`，自测里跑）：每个跑测试的项，它的测试文件（以及顺着引到的 `apps/` 下模块）用相对路径点名的（`'../x'`、`'./x'`），或从自己所在目录用字面量拼出来的（`join(here, '..', 'x')`、`resolve(import.meta.dirname, 'x')`、`new URL('x', import.meta.url)`）、仓库里存在的文件，都必须是该项的输入，否则逐条报出。看不到的：参数不全是字面量的拼接（`join(dir, name)`）、以别的目录为基准的拼接（`join(launcherDir, 'x')`）、文件自己所在的上级目录（作拼接的基准）、`node_modules/`；两个 typecheck 项不在内（tsc 只读 import，已由 src 的 glob 覆盖）。

**没有任何一项读的路径**（`VERIFY_NOT_INPUTS`，写死；上面点名的文件除外，输入优先）：`docs/`（site-test 除外；客户端测试里的 docs/ 只是夹具路径字符串）；`test/`（`test/fixtures/transcripts/` 除外）、`internal/`、`cmd/`、`webui/`、`go.mod`、`go.sum`、`Makefile`（Go 的 AIHub 与控制台；唯一例外是 stage 0：kiri-bundle、boot、launcher 等项点名了 `internal/bootloader`、`cmd/bootloader`、`go.mod`、`go.sum`，它们的测试构建 `bootloader`）；`conformance/`（运行时没有读；pf-core 的生成代码在 packages/ 里）；`deploy/`；`.github/`、`.polyforge/`；`tools/`（kit 里各项调用的文件已在上面作为输入，先于这条判定）；`apps/android/`、`apps/ios/`、`apps/brand/`（上面点名给客户端与 site 的几个文件除外）；根上的说明文件与 `.gitignore`、`.nvmrc`（Node 版本在工具链指纹里）。**既不是任何项的输入、也不在这张表里的改动判断不了**：那份记录对所有项都不用（全量跑），原因写进计划。判法本身出错时也一样全跑，不复用：某项的输入表读不出（`verify_inputs` 失败或什么都没打印），或判法没给出结果（`verify_plan` 只认以空格或 `?` 开头的答案）。

计划写在 `L/verify/plan.tsv`（每项 `reuse <记录> <提交>` 或 `run <原因>`），每项一行「复用自 <提交>」或「要跑：<原因>」；`L/verify/reused-from.txt` 每个复用项一行（名字、提交、记录），handoff 写明哪几项复用自哪个提交。`VERIFY_REUSE=0` 不复用（门禁的 `--no-reuse` 是它自己的，发布工具不读）。`--resume verify --only` 沿用本次运行的上次结果前，先核对工具链与环境和那次（`L/verify/fingerprint.txt`）相同，不同就拒绝、要全量跑。

**发版才跑的检查按路径登记**：仓库 `.polyforge/verify-scope.conf` 的 `release_check=` 把 test-desktop、test-local 和发布工具自测登记到它们的路径上，develop 车道的轻量验证碰到这些路径时在主机上跑 `lib/run-check.sh <项>`（与 verify 同一条命令、同一个 runner；要本机的发布配置，checkout 没装依赖时照 deps 装一次）。自测里的防漂移检查核对每条的名字是 verify 的一项（或发布工具自测）、路径都是该项的输入。build:web 每次都跑（它产出 Bundle 里的页面）；verify-installer、pf、package、bundle-check、六道门、各冒烟、drill、android-smoke、rehearse 都照跑。dry-run 的 verify 打印 `--commit`（或 HEAD）的计划，工具链取本 checkout 的安装。

演练（dev.31，dry）：dev.30 的 `2bc997a4` 记录（14 项、test-local=1）对提交 `be3de369`：两者之间改的 13 个文件里只有 `apps/client/test/local-workstation-smoke.mjs` 是某项（test-local）的输入，其余是 `.polyforge/`、`docs/`、`test/*.go`、`lib/smoke/verify-mac.py`（不在 14 项里）→ 13 项复用、只跑 test-local；改一个 `apps/client/src` 文件 → 6 个客户端项与 import 它的 service 两项、migrate 重跑；改锁文件 → 工具链不同，14 项全跑。

### 分路并行

`verify_items_run` 按 `lib/verify-items.sh` 的 `VERIFY_LANES` 把要跑的项分成几路同时跑：test-browser、launcher-test、channel-test 各自一路，kiri-bundle-test、boot-test、migrate-test、site-test 一路，其余各项（typecheck、test-unit、e2e、desktop、local、service typecheck/test）最后一路；每路里的项依次跑，**一次**拿重任务锁（`HEAVY_LOCK`），各项不再各自 flock。各路不共享东西：浏览器那路在自己的网络命名空间里（fixture 端口 4490、各 spec 自己的服务器），写 `L/verify/test-results` 与客户端的 `.cache/browser-fixture-4490*`；station 各项起服务时要么在自己的命名空间里（hubRun、release.test、segfetch 的 TLS 那例、netns 里的 channel、migrate、site），要么只用系统挑的临时端口（listen 0：cli、units、segfetch），临时目录各自 mkdtemp（`tools/test-station.sh` 用同样的命令同时跑它们）；test-desktop、test-local 在 `W/desktop`、`W/local` 里构建客户端副本；e2e 的 build:web 写它自己的目录；Xvfb（desktop、local）自选空闲显示。launcher-test 的测试文件在 8 个 CPU 以上六个一起跑，不到 8 个时一个一个跑（`--test-concurrency` 由命令自己按 `getconf _NPROCESSORS_ONLN` 定）；channel-test 的 segfetch.sh 用例在 dash 与 bash 下同时跑（`channel/test/run-tests.sh`，各有自己的服务器与文件）。不许写死端口或临时目录以外的固定路径，否则并发下会撞车。1 分钟负载超过 `VERIFY_PARALLEL_MAX_LOAD`（默认 CPU 数的 3/4）时先等它降下来，每 5 秒看一次，最多 2 分钟（门禁前一组留下的负载在这段时间里会降下去），仍超过才串行；`VERIFY_PARALLEL=0` 或只有一路有项时也串行。浏览器那路的 Playwright worker 数：`VERIFY_BROWSER_WORKERS`（默认 4，经 `CLIENT_BROWSER_WORKERS` 交给客户端的 playwright.config.ts：每个 worker 一路 fixture 服务器，端口 4490＋20·i，都在浏览器那路自己的网络命名空间里，别的路碰不到）。

## verify 只重跑失败项

verify 有子项失败时，步骤最后一行给出命令：`dev-release.sh <模式> --version <v> --resume verify --only a,b`。`--only` 的名字是 14 项与 `build-web`；只重跑这些，其余沿用本次运行同一快照（`L/verify/snapshot.txt` = 冻结的提交与指纹）的上次结果，全部为 0 才算 verify 通过，之后照常往下跑。快照变了（从 freeze 续跑过）或某项在本次运行里还没有结果，就拒绝，要去掉 `--only` 全量跑。`exit-codes.tsv` 只追加，同一项以最后一行为准。

## 只发主页（site）

只改了 V/site（主页文案、install-mac.sh、verify 页）时用它，取代 PUBREL 的 `site-only.sh` 和 HOTFIX1 的手工流程。不构建、不签名、**不读私钥**，不碰信封和 index。

```bash
$R/dev-release.sh site --channel rc --dry-run   # 用 V/site 与镜像目录三个频道的线上信封 build，打印对线上主页的 diff；什么都不写、不连 VM
$R/dev-release.sh site --channel rc             # 发布（owner 看过 dry-run 的 diff 后）
$R/dev-release.sh site --channel rc --until rehearse   # 演练完停下；之后 --resume publish-vm --channel rc
```

- 计划 `stage rehearse publish-vm`（`plan_for site`）。主页只有一个，`--channel`（续跑也要给）只决定版本取哪个频道：镜像目录里该频道线上 `index.json` 的版本（`live_index_version`），只用来给 run 命名和 `promote --confirm`；给了 `--version` 就必须等于它。运行目录 `sessions/<UTC>-286-site-<频道>-<版本>-<hex>`，日志 `raw/` 同名；不更新 `state/`。
- **stage --site-only**（`lib/steps/stage.sh`）：
  1. `W/source/apps/` ← 发布提交（HEAD，要求干净、detached、= `--commit`、有本地门禁的有效签名结果）的 `site/`、`workstation/channel/{envelope.mjs,segfetch.sh}` 与导出 skill 的三个文件（`git archive` 这几个路径；build.mjs 内联 segfetch.sh；rehearse/publish-vm 用这份 envelope.mjs 验签），提交写 `W/source-commit.txt`，指纹写 `W/source-files.sha256`。`SITE_V` 可换成一个产品树（测试用）。
  2. VM 的主页文件（`pub_ssh status --json` 的 `.site`）必须与镜像目录相同，否则停（publish-vm 只比较频道，不比较主页）。
  3. `stage.mjs site`：build.mjs 用镜像目录里 release、rc、dev 的线上 mac（及 android）信封 build（build.mjs 用 `DIST_PUBKEY` 验签；rc 没有线上 mac 信封就拒绝），逐个与线上 `site/<path>` 比较，**只把变了的和新增的**放进 `W/channel/upload`；`plan.json` 写 `siteOnly`、`changed/added/unchanged/remove/liveOnly`：线上有、这次不再生成的文件里，pf-channel 发布过的（镜像目录 ledger 里该路径最后一行是磁盘上这份字节的写入）进 `remove`（`export-v02/` 下以 sha256 命名的导出 skill 除外：老版本主机的「数据迁移」提示词还指着它，一律留在线上，算 `liveOnly`），由本次 promote 最后删除（PROMOTE.json 的 `remove`；内容留在 `pointers/`，`revert --snapshot` 能还原；dev.31 起）；其余（provision 的占位页、手放的文件）是 `liveOnly`，不删。只删不传也是一次发布。
  4. `site_only_guard`（lib/common.sh）、`W/channel/site.diff`（`diff -u` 线上 → 新）。没有变化：写 `W/channel/noop`，运行在 stage 之后以 0 结束，不上传、不 promote、不存快照。
- **拒绝非主页条目**：dev-release.sh 在 rehearse 和 publish-vm 之前都先跑 `site_only_guard W/channel`：plan.json 的 `files` 必须为空、指针只能是 `site/<path>`；PROMOTE.json 的条目与之相同；`upload/` 里只有 PROMOTE.json 与 `files/site/**` 的普通文件。不符就记 rc 1，原因在该步日志里，VM 不动。
- rehearse、publish-vm 是常规的同一两步。publish-vm 把发布前的 VM 状态存成 `mirror/snapshots/<run>.json`；`W/handoff.md` 是本次摘要（上传/未变/删除/只在线上的文件、各步 rc、快照与回退命令）；公网后检查另核对删掉的文件答 404。
- **回退**：`W/handoff.md` 里的两行 `revert --snapshot`（VM、镜像目录各一次），主页文件回到发布前，频道指针不变。
- dry-run 打印的 diff 对的是镜像目录；实跑另外核对 VM = 镜像目录。
- 主页里的下载链接、版本、sha256 都来自线上信封；要换 Mac/Android 版本就是一次正常发布（bundle/full），不是 site。
- 测试：`test/channel/stage-test.sh`（`stage.mjs site`）、`test/channel/pipeline-test.sh` 末段（fake VM 上的 dry-run、发布、无变化、快照回退、拒绝非主页、主页不再生成的文件被删并能回退）、`test/run-tests.sh`（计划、`site_only_guard`、参数）。测试用 `RELEASE_SESSIONS`、`RELEASE_RAW`、`RELEASE_RUN_LOCK` 把运行目录和锁放进临时目录。

## 发布演练（--rehearsal）

`dev-release.sh full --rehearsal --version V [--commit SHA] [--until STEP] [--keep-going]` 把整条发布流程跑到 rehearse 为止，不碰线上：

- **频道与密钥**：只发 `test` 频道（`--channel` 不给，或给 `test`），签名用运行开始时在 `W/rehearsal-key/` 里新生成的一次性 Ed25519 密钥（0600）。发布私钥（配置的 `PF_RELEASE_SIGNING_KEY`）全程不读：Bundle、信封、扫描都用 `DIST_KEY`，演练时它就是一次性密钥。主机镜像的 channel.json 与 `test-in-image.sh --key-id` 用一次性公钥的 key id；test 频道不上传公钥文件（pf-channel 只服务 `dl/keys/dev.pem`）。演练签出的东西用的是 test 频道和陌生的 key id，任何主机都不会接受。
- **起点**：冒烟起点镜像取上次发布所去频道（`last-release.env` 的 `LAST_CHANNEL`）的 `last-full-<频道>.env`。
- **步骤**：`rehearsal_plan full` = full 的计划到 rehearse 为止，再加 docker-restore、secret-scan；没有 publish-vm、prune-vm、handoff。preflight 不问 VM、不查线上证书，安全门 5（vm-check）记 SKIP；门 2 的锚点是一次性公钥本身，Mac 应用在代码里钉的是 dev 公钥，单独按 dev 公钥核对。
- **收尾**：不管成败，退出时（EXIT trap）本次取过 Docker 基线、而 docker-restore 还没通过的，就跑一次 docker-restore（日志 `L/steps/rehearsal-restore.log`；演练还会删掉本次的主机镜像标签），然后删掉一次性私钥。
- **发布状态与制品**：读 `W/state`、`W/artifacts` 两份副本（能硬链接就硬链接，否则复制）。演练写进去的东西（扫描缓存、新 level 第一次构建出的 B）不会成为下一次发布的输入；发布状态（`last-release.env` 等）不变。
- **命名与续跑**：运行目录叫 `<UTC>-286-rh-<tag>-<hex>`，Docker 前缀是 `pf286-rh-<tag>-`，发布的 `--resume` 找不到它们；演练不续跑（`--resume` 被拒），每次从头跑。
- 失败时只打印失败的步骤和日志，不写 handoff。

仓库自己的演练程序是 `.polyforge/rehearse.sh`（由 `.polyforge/rehearsal.json` 声明）：在本 clone 的一次性 worktree 里检出要演练的主线提交，像发布那样先拼接升级说明片段（在 worktree 里本地提交，不推送），版本默认取上次发布的下一个号（`rehearsal_version`），等发布锁最多 `PF_REHEARSAL_LOCK_WAIT` 秒（默认 7200），然后跑上面的命令（带 `--keep-going`）。结果 JSON（`--out`，也打到标准输出）记下主线提交、拼接后的提交、版本，以及每一步和 verify 每个子项的 pass、fail、not-run。退出码：0 绿，1 红，2 出错（preflight、baseline、docker-restore 失败，等不到锁，提交不存在等）。`--rerun a,b` 只重跑这几项（步骤名，或 `verify:<子项>`），跑到其中最靠后的那一步为止。运行目录只留 `steps.tsv`、`release.env`、`source-commit.txt` 和 `gates/`，日志留着；演练目录超过 14 天就删。

`.polyforge/rehearsal.json` 的 `release_paths` 除了发布工具，还盯着这些冒烟会碰到的产品路径：安装器与 compose、主机服务（`apps/workstation/service/**`）与 `test-host.mjs`、Kiri 启动、迁移、client 的 main/preload 与本机页接口、安卓。落地碰到其中任何一个就该马上演练，其余落地每天演练一次（由人或管家按 `decideRehearsal` 的判断建演练票）。版本票的发版门禁要求：本分支最近一次结束的演练是绿的，并且覆盖发版批次钉住的提交（演练记录里该仓库的 `covers` 列出了它：演练提交本身，或沿主线往前、到最近一次改发布路径的提交为止）。分支上从来没有演练记录时不要求。

## 失败了怎么续跑

1. 终端会打印失败的步骤、日志尾部，以及续跑命令。`W/handoff.md` 会标出「未完成」。
2. 修好问题后，执行 `dev-release.sh <mode> --version <v> --resume <step>`。脚本会找到该版本最新的运行目录（也可以用 `RUN_DIR=...` 指定），并检查前面各步最近一次的退出码是否都为 0，再从 `<step>` 往后跑。
3. 续跑沿用该次运行记录的频道、`--commit` 和上次发布状态（`W/release.env`）；续跑可以另给 `--commit`（移动发布 worktree 之后）。
4. 冻结之后的续跑要求 HEAD 仍是冻结的提交，或与它只差 `tools/release/**`（见「发布 worktree」）；改了产品代码就提交、移动发布 worktree，从 `freeze` 续跑（会重建快照，之后各步全部重跑），或者干脆新开一次运行。
5. verify 失败只需重跑失败的子项：`--resume verify --only a,b`（见「verify 只重跑失败项」）。
6. 发布做到一半时，从 `publish-vm` 续跑即可：字节相同的会自动跳过（publish-vm 失败已回退时 exit 10，从 publish-vm 续跑补齐）。

`W/steps.tsv` 每步一行，列为 step、rc、started、ended、log，只追加。同一步以最后一行为准。

## 发布状态（STATE_DIR，发布配置的 PF_RELEASE_STATE_DIR）

- `last-release.env`：上次发布（不分频道）的版本、模式、运行目录、提交（`LAST_COMMIT`；dev.28 及以前没有，freeze 就不比较）、频道（`LAST_CHANNEL`）。
- `last-full-<频道>.env`（`common.sh` 的 `last_full_file`）：该频道上次**构建镜像**的发布（image 或 full）的版本、运行目录、两个架构的镜像和 ID，也就是这个频道的主机在跑的镜像；bundle、app 发布的冒烟从它起步，preflight 要求它在（频道第一次发布：`lib/seed-state.sh --full --channel <频道>`，或从别的频道的文件复制一份）。**一次性迁移**：这套状态之前只有一份 `last-full.env`（rc.3 的镜像，也就是 rc 频道那台主机在跑的）：第一次发布前改名为 `last-full-rc.env`，并在 `last-release.env` 加一行 `LAST_CHANNEL=rc`。smoke-bundle 用它的 amd64 镜像作现有无种子镜像；legacy-adopt / revert 的旧镜像改用 `common.sh` 的 `LEGACY_*`（dev.25，BANNER）（M 之前写的 `RUNTIME_TAG`/`RUNTIME_SRC` 两行已不再使用，下次 handoff 重写时去掉）。
- `releases.tsv`：发布历史，列为版本、模式、时间、W、指纹、提交（第 6 列 dev.29 起才有）。
- 门禁记录与签名结果不在这里，在发布数据目录的 `gate-records/`（见「本地门禁的记录与签名结果」）。
- `scan-cache/`：安全门 1 的扫描缓存（`<扫描器 sha>/<公钥 SPKI sha>/seg-*.jsonl`，只有类别、成员路径、匹配摘要）；扫描器一改、换密钥，旧缓存自动不用；删掉只会让下一次扫描变慢。
- kit 进 monorepo（dev.29）时这个目录要搬到仓库外（例如发布数据目录下的 `state/`），改配置里的一行。

**第一次使用**：dev.22 是手工发布的。它结束后，先把它登记为上次的 full 发布：

```bash
D22=$PF_RELEASE_SCRATCH/sessions/20261201T124332Z-286-dev22-04f6
$R/lib/seed-state.sh --full --channel dev --version 0.3.0-dev.22 --run $D22   # 若那次发布对应某个提交，加 --commit <sha>
```

seed-state.sh 只读文件。它要求 `$D22` 里有 `release/dev2/<arch>/`、`image-<arch>/image-id.txt`、`source-files.sha256`。

## 目录

- `dev-release.sh`：入口，负责参数、运行目录、步骤循环、steps.tsv、续跑和锁。
- `lib/config.sh`：读仓库外的发布配置（见「发布配置」）；`config/release.env.example`：只有占位符的模板。
- `lib/common.sh`：把配置映射成 kit 的变量、常量（名字、频道）、纯函数、dry-run 感知的执行器、签名与扫描函数、看门狗（`run_watched`、`step_limits`）、`keep_going_step`。
- `lib/gates/`：安全门 gates 的脚本：`secret-scan.py`（扫描、缓存、`--self-test`、`--fuzz`）、`secret-allow.tsv`（白名单）、`trust-chain.py`、`envelopes.mjs`。
- `precheck.sh`：冻结前对 checkout 跑 kit 的检查（见「冻结前检查」）；本地门禁的 G8 在快照上跑它。
- `lib/steps/<step>.sh`：各步骤。
- `lib/verify-items.sh`：verify 的 14 项（`VERIFY_ITEMS`）、命令（`verify_item`、`sub`）与输入（`verify_inputs`、`verify_hits`、`verify_diff_hits`），verify 步骤与本地门禁的 G8 共用；common.sh 会 source 它。
- `lib/smoke/`：冒烟、Mac 核对（`verify-mac.py`，`--static` 只查客户端构建）、界面字面量检查（`ui-literals.py`）、keep-going 帮手（`keepgoing.mjs`）、SSH e2e、对外访问 e2e 的辅助脚本（来自 dev.22 的版本并做了通用化），以及 M 的 `msmoke.py`（本地测试频道与 upgrade / rollback-broken / legacy-adopt / revert）。来源见 `SOURCES.txt`。<br>**这些脚本里的功能断言随功能演进，要在这里修改，不改流程。**
- `lib/run-desktop-smoke.sh`：Electron 冒烟，默认 test:desktop，也跑 test:local（source 和 packaged 两种模式；source 模式把 client 复制成同样的仓库布局：`apps/client`、根 `node_modules` 与 `tsconfig.base.json` 的链接或副本）。
- `lib/seed-state.sh`：登记手工发布的版本。
- `lib/templates/UPGRADE.md`：Mac 包的升级说明模板；`UPGRADE-<版本>.md`：该版本自己的说明（有就用它）。
- `test/run-tests.sh`：只用合成发布配置，使用仓库内已公开的频道公钥针脚和临时生成的测试签名密钥，不读取默认 `release.env`。PATH 里放了假 docker；也跑 `test/channel/` 和 `envelope.test.mjs`。要 `jq`、`caddy`（2.10）、`rsync`、`zstd` 在 PATH 上。`test/inputs-reach.mjs`：按项输入的守护用例（见「按项复用」）。
- `vm/`：分发 VM 的 kit（provision.sh、vm-check.sh、restore-from-mirror.sh（dev.31：从镜像目录重建新 VM 的频道）、files/ 里的 pf-channel、pf-channel-ssh、pf-vm-selfcheck 与 pf-vm-check.{service.tmpl,timer}（dev.31：VM 每日自检）、remote-restore.sh、channel-e2e.sh、lib/stage.mjs：`build` 常规上传、`site` 只发主页、`retain`、`verify-tree`，lib/root-ssh.sh：root 的 ssh 只信钉住的主机公钥），见 `vm/PROVISION.md`。
- `examples/`：`dry-run bundle` 和 `dry-run full` 的输出示例（0.3.0-dev.26 / 0.3.0-dev.27，上次 full 为 dev.25）。
- 制品存档不在本目录，在频道任务目录的 `artifacts/`：`base/L<level>/<arch>/`（B）、`caddy/`（钉住的 Caddy）、`android/<版本>/`（该版本要发的 APK 与 `android.json`）。
- 某个版本要随发布带上 Android APK（只有 app 与 full 计划会发）：发布前执行 `lib/android-pin.sh <APK> <版本> <交付方给的 sha256> <构建它的 V/android 目录>`。**第 4 个参数必须给**：app/full 的 preflight 要求 `android.json` 有 `sourceSha256` 且 `android-src.tar.gz` 在（android-smoke 用它重建核对并构建 x86_64 冒烟包）。它从 APK 本身读 versionCode、versionName、minSdk、native-code（只收 arm64-v8a）和签名证书，并从第 4 个参数的 `app/build.gradle.kts` 读唯一一行 `val minHost = "<版本>"`（APK 配对所需的最低主机 Bundle，写成 `android.json` 与 android 信封的 `minHost`，主页据此显示「主机需 … 或更新」；读不出就拒绝），把 APK 复制成 `artifacts/android/<版本>/polyforge-android-<版本>+<versionCode>-arm64.apk` 并写 `android.json`。stage 每次都核对 sha256 和大小，再作为本次频道的 android 条目发布（频道版本 = 发布版本）。存档按版本分目录，下一个版本不会重复发同一个 APK。
- 依赖不在本目录，在频道任务目录的 `deps/`（见下）。

检查命令：`shellcheck -x -P SCRIPTDIR -s bash dev-release.sh precheck.sh lib/*.sh lib/steps/*.sh test/*.sh test/channel/*.sh vm/*.sh vm/files/remote-provision.sh vm/lib/*.sh`、`shellcheck -s sh vm/files/pf-channel-ssh`；`bash test/run-tests.sh`。

## 外部依赖与已知风险

- **deps/**（`$PF_RELEASE_DATA_DIR/deps/`，1.3G）：都是从原位置 `cp -a` 复制来的，sha256 已与原件逐文件核对，原件保留未删。包括：
  - Playwright 浏览器、GTK 与 linux-libs、rcodesign、Kiri 运行时归档、certutil（trust-tools）；
  - `tailscale-e2e/`：pkgs.tailscale.com 的 1.104.7 镜像（`mirror/`：stable.json、distsign.pub(.sig)、amd64 tarball 及其 .sha256/.sig，2026-12-02 与线上逐字节相同）和 Headscale 0.29.8 的 linux/amd64 二进制（`headscale/`，sha256 与 GitHub 发布的 checksums.txt 一致，也钉在 e2e 里）；
  - dev.14 的 pf 制品（`pf-artifact-v0.3.0-dev.14`）、dev.14 的 channel-context 与运行时层源码（`source-dev14`）仍在 deps/（SHA256SUMS 覆盖），脚本不再读（pf 从发布提交编译）。
  - `SHA256SUMS` 和 `SYMLINKS.txt` 覆盖这些文件；`SOURCES.tsv` 记录每项来自哪里。
  - 脚本只从 deps/ 读取（lib/common.sh）。preflight 每次都会核对 sha 和符号链接。
- 仍受 scratch 保留期（14 天）限制的只剩上次 full 的运行目录（preflight 要求它在）。
- 冒烟和 smoke-local 用固定端口 30143、30144，靠重任务锁串行。不要与其他占用这两个端口的运行同时跑。对外访问 e2e 只发布到 127.0.0.1 的随机端口。
- package 前要求快照指纹不变。如果测试在快照里写了 node_modules、out、.cache、test-results（与 `apps/client/release`）以外的文件，这一步会失败，并给出漂移清单 `W/snapshot-drift.txt`。
- 没有纳入流程的项（owner 的清单里没有）：Linux 真装（linux-real-install）、真实 Pi 下的 service 全量、Pi 扩展冒烟、arm64 权限 probe。Kiri 本机冒烟（client `test:local`）自 dev.25 起在 verify 里跑。
- 主机更新路由（`/api/host/update`）：冒烟的主机按 Mac 的方式以 HTTP origin 运行，真跑的两次（同版本、频道没有的版本）都不重启主机；带重启的真实升级在对外访问 e2e 的第 4 项里，经 HTTPS 主 origin（`-front` 扮演 Caddy）发起，dev.31 起即在 HTTPS 下验证（之前只在 HTTP 上验）。`-front` 是测试镜像里挂进来的 Node，不是 Caddy 本身；Caddy 前端的握手（IP 证书、`default_sni`）由 smoke-local 的 `--https` 和 ssh-e2e 的 HTTPS 安装覆盖。
