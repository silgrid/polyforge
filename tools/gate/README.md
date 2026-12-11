# 本地门禁（tools/gate）

仓库唯一的完整验证。只在维护者控制的门禁主机上跑（就是发版主机：要发布配置、发布依赖和签名私钥）；GitHub CI 不跑测试，只核对这里签出的结果（`.github/workflows/pf-ci.yml` 的 `gate-verify`）。

```
tools/gate/gate.sh [--release [--release-version V --commit SHA]] [--no-reuse] [--base REV] [--out DIR] [--groups G,G...]
tools/gate/post.sh [--repo OWNER/NAME] COMMIT        # 推送之后，把签名结果贴到提交上
node tools/gate/result.mjs verify --public-key tools/gate/release-public.pem --commit SHA [--groups tools/gate/groups.tsv] [--release [--release-version V]] RESULT
```

- 在要验证的提交的**干净 checkout** 里跑（HEAD 就是被验证的提交；有改动或未跟踪文件就拒绝）。跑的是这个提交自己的 `tools/gate/`。
- 读发布配置（`PF_RELEASE_CONFIG`，默认 `~/.config/polyforge-release/release.env`，同发布工具）：记录与签名结果写在它的数据目录 `gate-records/`，签名用 `PF_RELEASE_SIGNING_KEY`。
- 要 root：每一项都在私有挂载命名空间里跑，签名私钥那个文件被 `/dev/null` 盖住，测试读不到；`netns` 的项另外只有 lo。签名是全部项跑完后单独的一步，私钥只走 stdin（`lib/record.sh` 的 `gate_sign`）。这只防事故：外部贡献的代码先审再跑。
- 门禁主机本身就是 polyforge 主机：开跑前去掉本机 station 的设置（全部 `PF_STATION_*` 与 `PF_DAEMON_SOCKET`），`PF_STATION_STATE` 指向本次 `--out` 下的空目录 `inherited-station-state/`。测试起的 station 若用了继承来的状态目录，只会写到那里；跑完它不空就失败、不写记录（Go 测试另有 `internal/testenv` 给每个测试进程自己的状态目录）。
- 退出码：没有失败项时为 0（首次原生发布的 `G5.compat` 可为明确的 N/A，见下）。日志在 `--out`（默认 `<发布 scratch>/sessions/<UTC>-gate-<提交>`），每项一份 `<组>.<项>.log`，终端每项一行。
- `--groups` 只跑列出的组（prep 总在最前）：部分运行，不写记录、不签名。合入后的快检就是 `--groups Q`。
- `--base`：comment-lint、`git diff --check`、loc-report 的基准，默认与 `origin/main` 的 merge-base（没有就是 `HEAD^1`）。

## 组（groups.tsv）

`groups.tsv` 是组和项的唯一定义（格式见它的文件头）；`gate.sh` 按表的顺序跑，命令都在仓库根执行，可用 `GATE_NODE`（真实的 node 路径）、`GATE_BIN`（prep 构建的 pf、aihub、fakepi）、`GATE_OUT`（本次的日志与临时目录）、`GATE_BASE`、`GATE_REPO`。

| 组 | 跑什么 | 复用 |
|---|---|---|
| prep | 根 `npm ci`、webui 构建、构建 pf / aihub / fakepi | 每次 |
| Q | 快检：ui-literals、knob-audit、发布工具脚本语法与扫描器自测、test:local 字样、发版测试盘点（`release-suites.py` 对 `release-suites.tsv`）、comment-lint、loc-report（只记录）、文档钉值、`git diff --check`、mypy（3.12）、门禁自己的测试 | 每次 |
| G0 | `make build vet fmt xrefs`、Go 单元包（conf 的第一条 `full_command=`）、fragments-composed、步骤脚本单测（Python 3.12） | 整棵树相同 |
| AU | govulncheck 版本对钉值、依赖审计（要联网，结果随公告变） | 每次 |
| G1 | CLI 金样回放（`packages/pf-cli/test/replay/run.ts`）、Go `TestConformance*`（跑到 0 个算失败） | 每次 |
| G2 | pi 不低于钉值、`test/e2e-parallel.sh` 全量（netns，开发入口）、要联网的两例另跑 | 整棵树相同 |
| G3 | 正式入口 kill -9 集（`test/suites/kill9.d/`，一次一个；跑到的个数必须等于名单） | 去掉 docs、tools/release、apps/android、apps/ios |
| G5 | 真 station 探针（degraded、owner）、原生主机恢复矩阵（host-native）、离线双向兼容（compat） | 每次（兼容依赖本地制品） |
| G6 | 正式入口黑盒（`test/suites/entry.d/`） | 同 G3 |
| G8 | `lib/g8.sh`：HEAD 归档成快照、照发布的 deps 步装依赖、快照里构建客户端，再跑 `precheck.sh`（第 1–7 项）和发版 verify 的 14 项（`tools/release/lib/verify-items.sh`，同一命令，按项复用；按它的 `VERIFY_LANES` 分路同时跑：Playwright、launcher、channel、其余 station 四项、其余各项）；另有全部 typecheck、6 个包的单测（netns，`tools/test-unit.sh` 同时跑）、发布自测（真配置） | 整棵树相同（14 项另按各自输入复用） |
| G4 | 只在 `--release`：与 `g4-target` 写的回退目标做跨实现续跑（`test/g4_crossimpl_test.go`，build tag `g4crossimpl`）；目标按提交构建一次，存在数据目录 `gate-impl/<提交>` | 同 G3 |

- 复用：一组的指纹 = 该组在 `groups.tsv` 的行 + HEAD 的已跟踪文件（减去该组排除的路径）+ 工具链与环境行（`tools/release/lib/toolchain-fingerprint.sh`）。本机以前某次记录里这组的指纹相同且各项全 0，就整组拿过来，记录写明来源；`--no-reuse` 全跑。`tools/gate/` 自己改了，指纹都变。
- 不在门禁里的：ELD 性能（`conformance/go/e6xval/run.sh`，只出数字，按需手测）。
- 并行：组按顺序跑，组内按项顺序跑；`gate_run_item` 是一项的唯一入口。

## G5：离线兼容制品

在维护者的隔离测试环境里运行。`G5.compat` 在只有回环网卡的命名空间内调用下列入口，不下载、不装到门禁主机、不接受远程地址或自选驱动：

```sh
PF_COMPAT_MANIFEST=/path/to/compat.json tools/gate/gate.sh --groups G5
# 单跑制品与探针入口（装好实物驱动后也必须在隔离测试环境运行）：
node tools/gate/lib/compat.mjs /path/to/compat.json "$(git rev-parse HEAD)"
```

首次原生 `0.3.0-rc.5` 没有上一原生版。冻结提交 F 后，在干净、非浅克隆的 detached worktree 运行 `tools/gate/gate.sh --release --release-version 0.3.0-rc.5 --commit "$F"`；仅检查 G5 可追加 `--groups G5`（不签名）。无需提前创建 tag。这个候选必须正好是 HEAD，无可达的上一原生发布 tag、无冲突的发布 tag，且未提供兼容清单，兼容探针才退出 79（N/A）。门禁签名绑定版本和提交，并保留 `G5.compat=na:0.3.0-rc.5`，不是 0。演练和发布用同一 F 和 `--version 0.3.0-rc.5`；最终发布才创建 `v0.3.0-rc.5`，必须指向同一个 F。旧容器主机不作为原生 N-1；候选客户端对缺 `minClient` 的旧主机应正常拒绝并提示人工迁移，另验，不由 N/A 代表。

后续版本，维护者从已核对来源的本地发版缓存准备 `compat.json`：`schema: 1`、`commit`（候选完整 SHA），以及 `current`、`previous` 两个对象，各有 `client` 和 `host`，每件填 `version`、同目录的普通文件名 `file`、小写 `sha256`。`previous.commit` 与两个 `previous.*.version` 必须匹配 HEAD 可达的上一原生发布附注 tag；不接受旧容器或 dev 包。另用同样形状的 `outside` 提供低于兼容范围的客户端与主机，以实测两个升级方向。摘要只核对输入字节身份，不替代发布签名或制品来源验证。

主机只认安装根的 `.release.json` 与无凭据 `GET /api/version` 里一致且明确的 `version`、`minClient`（GA 或 RC，不从 tag、旧信封或频道猜）。客户端必须由真实构建报告自身 `version`、`minHost` 以及连接结果，拒绝时核对提示。需要跑矩阵时，「缺制品/缺测试驱动」退出 78，声明缺失或不符、连接/提示失败均为非零。此增量没有接入实物驱动，因此后续发布仍被挡住；Q 自测只核对边界，不代表真实兼容。`G5.host-native` 单独运行 `bash tools/gate/host-native`，覆盖状态层的中断续跑和并发，不代表已验证 systemd 生命周期、SSH 中断、实际重启或旧版迁移。

## 记录与签名结果

- 记录 `gate-records/<提交>.txt`（`lib/record.sh`）：`commit`、工具链与环境行、`recorded`、`work`、`release yes|no`、每组一行 `group <组> <指纹> <run|来源记录>`、每项一行 `item <组.项> <退出码> <日志> <run|来源记录>`。发版 verify 按项复用其中 `G8.<14 项名>`（`tools/release/lib/verify-items.sh` 的 `verify_plan`）。
- 签名结果 `gate-records/<提交>.result`（`result.mjs`）：纯文本 payload 加最后一行 `signature <base64>`（对 payload 字节的 Ed25519 签名，发版签名私钥）。payload 第一行是类型标记 `polyforge-gate-result/1`，之后是 commit、recorded、release、可选的 release-version、工具链与环境行的 sha256（不带本机路径）、node/npm/go 版本、每组来源、每项退出码与来源、`result pass|fail`。发版信封只收 JSON 对象的 payload，所以两种签名互相冒充不了（`test/result.test.mjs` 两个方向都测）。
- 核对（`result.mjs verify`，CI 与发版 preflight 共用）：签名、公钥、格式、commit、所需组和结果均匹配。发版额外要求 `--release`、两个 G5 项齐全、`--release-version` 与首次原生 N/A 的身份一致；CI 核对签过的 N/A 记录，不据此批准其他版本发布。
- 公钥钉在 `release-public.pem`（发版签名公钥，key id `dev-1a312310322d2bf5`；测试核对它与客户端钉的、发布工具的 `DEV_KEY_ID` 一致）。

## 贴到 GitHub 与 CI

- `post.sh COMMIT`（门禁主机，用 gh 已存的登录）：先用钉住的公钥核对结果，确认 GitHub 已有这个提交（没有就停：先推送），再贴一条提交评论（结果原文在 ```` ```text ```` 块里）和 status `pf-gate`（success/failure，目标是那条评论），最后把这个提交失败的 `gate-verify` 重跑一次。
- CI 的 `gate-verify`（`ci-verify.mjs`）：读这个提交的评论，取最新一条能验过签、属于这个提交的结果；所需组齐全且无失败才绿。推送时结果还没贴，所以它每 10 秒问一次，最多等 `GATE_WAIT` 秒（900），等不到就红；结果晚到时 `post.sh` 会重跑它。PR 用 base 提交里的核对程序、公钥和组表。
- `ci-coverage.tsv`：CI 原来跑的每一项检查，现在由门禁的哪一项跑，或者为什么不要了（`internal/contracttest/gate_ci_coverage_contract_test.go` 钉住）。

## 发版与批次

1. 拼接升级说明片段并冻结提交 F（`go run ./tools/fragments assemble`），在干净的 detached 门禁 worktree 运行 `tools/gate/gate.sh --release --release-version "$V" --commit "$F"`。此时不创建发布 tag。
2. 门禁无失败后，按同一 V 和 F 演练，完成推送前密钥扫描，再推送 F（main）。
3. `tools/gate/post.sh F`。正式发布由发布入口为同一个 F 创建并推送 tag。
4. `tools/release/dev-release.sh … --version "$V" --commit "$F"` 的 preflight 以 V 和 F 核对门禁签名结果（`gate_result_check`），verify 按项复用 G8；不等 CI。演练沿用同一核对，未满足会提示。

## 其他文件

- `lib/`：各组用的脚本（`e2e.sh`、`g8.sh`、`g4.sh`、`build-impl.sh`、`go-conformance.sh`、`pin.sh`、`kit-scripts.sh`、`bins.sh`、`station-env.mjs`、`real-station.mjs`）。
- `release-suites.tsv` / `release-suites.py`：发布工具跑的每一套测试，门禁里谁也跑它，或者为什么只在发版跑（Q 核对两边一致）。
- `test-literals.py`：test:local 断言的中文字样还在产品源码里（Q）。
- `g4-target`：G4 的回退目标（一个 tag）；换目标时 `test/g4_crossimpl_test.go` 的期望跟着改。
- `test/`：`node --test 'tools/gate/test/*.test.mjs'`（Q 的 gate-selftest）：签名结果、CI 核对（假 API：无结果、改过内容、别的提交的结果各红一次）、post.sh（假 gh）。
