# 本地门禁（tools/gate）

仓库唯一的完整验证。只在维护者控制的门禁主机上跑（就是发版主机：要发布配置、发布依赖和签名私钥）；GitHub CI 不跑测试，只在推送 `main` 时核对这里签出的结果（`.github/workflows/pf-ci.yml` 的 `gate-verify`）；唯一的例外是 `.github/workflows/pf-windows.yml`，它只跑只有 Windows 才能跑的检查。

```
tools/gate/run.sh [gate.sh 的参数...]              # 完整档（full_command=bash tools/gate/run.sh）
tools/gate/gate.sh [--release] [--strict] [--no-reuse] [--base REV] [--out DIR] [--groups G,G...]
tools/gate/quick.sh BASE                             # 票自己的检查：BASE..HEAD 碰得到的快检项，全跑，一条红就红
tools/gate/post.sh [--repo OWNER/NAME] COMMIT        # 推送之后，把签名结果贴到提交上
node tools/gate/result.mjs verify --public-key tools/gate/release-public.pem --commit SHA [--groups tools/gate/groups.tsv] [--release [--allow-flaky]] RESULT
```

- `run.sh` 在能建挂载和网络命名空间（`unshare -n -m true`）时直接执行 `gate.sh`；不能时用 `docker inspect "$(hostname)"` 取当前容器的镜像和全部挂载，开一个临时容器跑（`--rm --init`、SYS_ADMIN/NET_ADMIN/apparmor、`--shm-size 1g`、antigravity 目录 tmpfs、node 链接、去掉镜像里的 polyforge、UTC/C.UTF-8、原样传 `HOME`、固定成 `$HOME/.local/bin` 加系统路径的 `PATH`），参数和退出码原样传递。`docker inspect` 取不到就非 0 退出并写明缺什么。
- 门禁独占机器：集成步骤按计划的 `exclusive` 用 `pf step run --exclusive` 跑；会话里手动跑（含发版提交上的 `--release` 或 `--release --strict --no-reuse`）用 `pf ops exclusive -- <命令>`。它等正在跑的票测试收尾，期间后来的测试排队，跑完自动放行；`pf ops status` 看谁在跑、谁在等。
- 调用时把超时设到 25 分钟以上（门禁约 11 分钟，步骤里的 Bash 默认 10 分钟）；有红的测试时另加复跑，最多 15 分钟（见「偶发」）。
- 有偶发项时，`run.sh` 跑完给每条偶发测试建一张草稿票「门禁偶发：<测试名>」，同名的票还开着就只加一条评论（`lib/flaky-tickets.mjs`）；建不成只打印，不改退出码。工作流步骤里（有 `PF_WI_ID`）不建：集成车道的 full-gate 步骤读清单建票，同名票开着时由票管家补评论（`workflows/integrate/steps/full-gate.md`）。

- 在要验证的提交的**干净 checkout** 里跑（HEAD 就是被验证的提交；有改动或未跟踪文件就拒绝）。跑的是这个提交自己的 `tools/gate/`。
- 读发布配置（`PF_RELEASE_CONFIG`，默认 `~/.config/polyforge-release/release.env`，同发布工具）：记录与签名结果写在它的数据目录 `gate-records/`，签名用 `PF_RELEASE_SIGNING_KEY`。
- 要 root：每一项都在私有挂载命名空间里跑，签名私钥那个文件被 `/dev/null` 盖住，测试读不到；`netns` 的项另外只有 lo。签名是全部项跑完后单独的一步，私钥只走 stdin（`lib/record.sh` 的 `gate_sign`）。这只防事故：外部贡献的代码先审再跑。
- 门禁主机本身就是 polyforge 主机：开跑前去掉本机 station 的设置（全部 `PF_STATION_*` 与 `PF_DAEMON_SOCKET`），`PF_STATION_STATE` 指向本次 `--out` 下的空目录 `inherited-station-state/`。测试起的 station 若用了继承来的状态目录，只会写到那里；跑完它不空就失败、不写记录（Go 测试另有 `internal/testenv` 给每个测试进程自己的状态目录）。
- 退出码：这次跑的每一项都是 0 时为 0；`--strict` 还要求没有偶发项（`--release` 只管跑哪些组）。日志在 `--out`（默认 `<发布 scratch>/sessions/<UTC>-gate-<提交>`），每项一份 `<组>.<项>.log`，终端每项一行。通过后结束前一律删掉中间文件（`g8/` 下的 `source`、`desktop`、`precheck`，以及 `e2e-*.shards`、`cache`、`bin`、`rerun-results` 和 `g8/verify` 里的 Vite 缓存，约 4 GB）；没有新的偶发时连 `g8/verify/test-results` 也删，只留日志和结果；有新的偶发时保留其中的失败截图、录像、trace 和日志；没通过的全留着查。
- `--groups` 只跑列出的组（prep 总在最前）：部分运行，不写记录、不签名。合入后的快检就是 `--groups Q`。
- `--base`：`git diff --check` 和 `Q.code-shape` 的基准，默认与 `origin/main` 的 merge-base（没有就是 `HEAD^1`）。

## 组（groups.tsv）

`groups.tsv` 是组和项的唯一定义（格式见它的文件头）；`gate.sh` 先校验队列/分路计划覆盖每个组和项恰好一次（`queue` 行声明前置，`lane` 行声明并行的一路），再按 `queue` 行串行跑完全部前置，然后并行跑各 `lane`（一路内的成员按列出顺序串行）。每项把退出码写到自己的结果文件，主进程按表的项顺序合并成 `codes.tsv`，组行按表组顺序每组写一次，记录和签名的行数、顺序与按顺序跑时相同。快检（Q）每项另有一行 `paths`，写哪些改动的路径能让它变红；门禁每次全跑 Q，票的检查（`quick.sh`，由 `.polyforge/verify-scope.conf` 调）按这一行挑。漏写或写错项名，两边都报错。命令都在仓库根执行，可用 `GATE_NODE`（真实的 node 路径）、`GATE_BIN`（prep 构建的 pf、aihub、fakepi）、`GATE_OUT`（本次的日志与临时目录）、`GATE_BASE`、`GATE_REPO`。

| 组 | 跑什么 | 复用 |
|---|---|---|
| prep | 根 `npm ci`、构建 pf / aihub / fakepi | 每次 |
| Q | 快检：[模块边界、测试名与代码写法](../archlint/README.md)（`arch-lint`、`arch-test`、`code-shape`）、knob-audit、发布工具脚本语法与扫描器自测、comment-lint-all（全树 `-all-check`，判失败）、文档钉值、已发布 SQL 目录冻结（`lib/sql-frozen.sh`，调用发布工具的 `sql_frozen`）、`git diff --check`、门禁自己的测试、发布工具里只读仓库文件的几项（`repo-checks`：`tools/release/test/repo-checks.sh`） | 每次 |
| G0 | `make build vet fmt xrefs`、AIHub 数据升级失败能退回（`testsql`：带 `aihub_testsql` 编译标记，只有这一项编译它）、Go 单元包（`make test` 的单元命令）、fragments-composed（拼好升级说明后，只重跑会读它的测试） | 整棵树相同 |
| AU | govulncheck 版本对钉值、`tools/audit-deps` 依赖审计（要联网，结果随公告变） | 每次 |
| G2 | pi 不低于钉值、真 Pi 的会话测试（`real-pi`：netns，模型是本地假服务）、`test/e2e-parallel.sh`（netns，开发入口；崩溃集归 G3、正式入口集归 G6、文档几条归 Q.docs-pins，这里跳过）、要联网的两例另跑 | 整棵树相同 |
| G3 | 守卫崩溃矩阵、十一个 SIGKILL 双重启、正式入口 kill -9 集（名单见 `lib/e2e.sh`）：名单分六路并行，每路独立 workspace、日志与耗时缓存，分片跨门禁沿用 G2.e2e 记下的耗时均衡（无记录则轮发）；跑到的个数必须等于名单（G6.entry 同一接法） | 去掉 docs、tools/release、apps/android |
| G5 | 原生主机恢复矩阵（`apps/hostop/test/`） | 每次 |
| G6 | 正式入口黑盒（名单见 `lib/e2e.sh`） | 同 G3 |
| G8 | `lib/g8.sh`：HEAD 归档成快照、照发布的 deps 步装依赖、快照里构建客户端，再跑 `precheck.sh`（客户端构建标记、页面禁用字样）和发版 verify 的各项（`tools/release/lib/verify-items.sh`，同一命令，按项复用；按它的 `VERIFY_LANES` 分路同时跑：Playwright、channel、其余 station 两项、其余各项）；另有其余工作区的 typecheck（`apps/desktop`、`apps/station` 由 verify 的 `typecheck`、`service-typecheck` 跑）、按包单测（netns，`tools/test-unit.sh` 同时跑未命中包） | 整棵树相同；否则 verify 和包单测各按项复用 |
| KIT | 发布工具自测（`tools/release/test/run-tests.sh`，临时配置），跑的时候 `apps/desktop/test`、`apps/station/test` 用空目录盖住 | 去掉这两个目录 |
| SC | 真模型场景回放（`node --conditions=source tools/scenario/run.mjs --scenario all --times 3`）：手动参考，不进门禁。自动轮（普通全门禁与 `--release`）都不跑；手动跑 `tools/gate/gate.sh --groups SC`，红灯不拦发版 | 每次 |

- 复用：一组的指纹 = 该组在 `groups.tsv` 的行 + HEAD 的已跟踪文件（减去该组排除的路径）+ 工具链与环境行（`tools/release/lib/toolchain-fingerprint.sh`）。本机以前某次记录里这组的指纹相同且各项全 0，就整组拿过来，记录写明来源；`--no-reuse` 全跑。`tools/gate/` 自己改了，指纹都变。
- **只跑改过的 spec**（`lib/browser-part.sh`）：`G8.test-browser` 要重跑时，先看最新的一份工具链相同、改动判断得了的记录。从那次到现在，它的输入里只有 `apps/desktop/test/` 的 `*.spec.ts` 变了，就只跑变了的文件和那次红过的文件（整个文件跑），其余用那次的结果；`G8.verify.log` 里有一行「test-browser 只跑 N 个文件：…」。那次红的是哪几个，从它的日志读。下面任何一种都全跑：产品代码、共用夹具或 `playwright.config.ts` 变了，删了或改名了 spec，改过的 spec 文件名里有字母、数字、`_`、`-`、`.`、`/` 以外的字符（Playwright 把它当正则），那次红的有一条不是写在 `*.spec.ts` 里，那次是红的或偶发而日志不在了、说不清每条都跑过或没有红的，那次是偶发而这次带 `--strict`，带 `--no-reuse`。命令带 `--forbid-only`：留着 `.only` 的一轮当场红，不会把没跑的当成上一轮的绿结果。
- G8.verify 里的核心验证按负载决定并行还是串行：门禁的 `lib/g8.sh` 把 `VERIFY_PARALLEL_MAX_LOAD` 设为 CPU 数的 1.5 倍（本机 48），外部已经设的值优先；发布的 verify 仍用它自己的默认（CPU 数的 3/4）；门禁的 `VERIFY_BROWSER_WORKERS` 默认 16。`CLIENT_BROWSER_LATE_AFTER` 让后 8 路等 `g2` 和 `g365` 完成，并行验证时还等其余验证项。父进程按表顺序等各路退出，写 `results/.lane.<路名>`，被杀的路也写。
- **自测看不到 `apps/desktop/test` 和 `apps/station/test`**，所以只改这两个目录时它用以前的绿结果。要读它们的检查放 `tools/release/test/repo-checks.sh`（Q 每次跑）：放进自测，读某个文件会红，先列目录再逐个检查则是空过，不会红。
- 不在门禁里的：ELD 性能（`conformance/go/e6xval/run.sh`，只出数字，按需手测）。
- `G8.unit-packages` 接在 G2 后面，不和 `service-test` 同时起跑：两边一起起跑时，`packages/execution` 的 `engine-parity` 慢约一半，会碰到 60 秒超时。
- `G8.unit-packages` 是展开入口：`lib/packages.mjs` 自己列出有 `test:unit` 的工作区，去掉 `apps/desktop`、`apps/station`（verify 的项跑它们）。它用 `.polyforge/arch.tsv` 的直接与间接依赖（含隐式底层、`ui-*`、`/model` 和尚未消除的越界边），哈希本包及闭包的 HEAD 路径、模式、对象和工具链环境。包外共享输入、未分类包保守计入，未分类的工作区看全树。只取指纹匹配且退出码为 0 的项。
- `packages/contract/test/reach.test.ts` 只在 `G8.unit-contract` 运行；它枚举其他包的路由，指纹额外计入所有包的 `src/**/*.ts`。`G6.entry` 独立覆盖正式入口，`G3.kill9` 不由单测代替。
- Playwright 在同一次 verify 内按领域拆为项目，共用 workers 和各自的夹具槽。单跑某领域：`npm run test:browser -- --project='*-ui-session'`。不传项目过滤即全跑，verify 的 `test-browser` 仍按整套记结果。
- `SC.replay` 运行 `node --conditions=source tools/scenario/run.mjs --scenario all --times 3`，由场景入口核对十个场景的稳定性，降级为手动参考（owner 12-14：真模型场景回放不再作发版门禁）：只在 `gate.sh --groups SC` 手动跑，缺入口或非零退出都只进日志，不拦发版。
- 并行：`queue` 行串行先跑（`before` 声明 prep、Q、G0、AU），之后各 `lane` 同时跑：G2→G8.unit-packages、G3→G6→G5、G8.verify、G8.typecheck-all→KIT、SC；一路失败或中途退出时其他路照常跑完，缺失的选中项记为失败，最后按表顺序合并并列出全部失败项；中断时按进程树逐路结束子进程，不向自己的进程组发信号；`gate_run_item` 是一项的唯一入口，只在 `--groups` 选中的组上跑（prep 总是先跑），未选中的组/项不写结果与记录。

## 偶发：红的测试单独复跑

全部分路跑完后，界面（`G8.test-browser`）、服务（`G8.service-test`）、单元（`G0.go-units`、`G8.test-unit`、`G8.unit-*`）和验收测试（`G2.e2e`、`G2.e2e-network`、`G3.kill9`、`G6.entry`）里红了的项，从日志取出红的测试名，每条用原来的方式单独连跑 20 次（`lib/rerun.sh`、`lib/rerun.mjs`，输出在 `<组>.<项>.rerun.log`）：

- Node 的测试 20 次之外，再把它所在的文件整个跑一遍，也要全绿：日志看不出文件是否在红的那条之后崩溃、漏跑了后面的测试。
- 全过：这一项是「偶发」，记录里退出码写 0、来源写 `flaky`；测试名、提交、日志路径写进本次目录的 `flaky.tsv`，结尾打印一行。复用来的偶发没有新的 `flaky.tsv`，结尾标「偶发，复用自…」，不写不存在的路径、不建票。
- 有一次红，或一项里红的超过 5 条：真红，退出码不变。
- 日志不能说明这一项的每条测试都跑过时也算真红，不复跑：取不出测试名、Playwright 报 `did not run`（串行文件里红的那条之后的测试）、`a && b` 的后半段没跑、Go 包编译失败、panic 或没跑到自己的 `FAIL` 行就退出。
- 所有项的复跑合计最多 15 分钟（`lib/rerun.sh` 的 `GATE_RERUN_LIMIT`；步骤里一条命令的窗口约 29 分钟，门禁本身约 11 分钟）：到点就结束还在跑的，没跑完的项都算真红，写明「复跑没在 15 分钟内跑完」。

默认（包括不带 `--strict` 的 `--release`）放行偶发：退出 0，结尾列出偶发项并写「通过，其中偶发 …」；加上 `--strict` 一条都不收，退出 1。签名结果仍按发版核对规矩判：只有发 dev 版（`X.Y.Z-dev.日期.N`）时，发布工具的 preflight 用 `result.mjs verify --release --allow-flaky` 核对，单单放行偶发，其他要求不变；rc 和正式版照旧拒绝。来源 `flaky` 会一直带着：不带 `--strict` 整组复用时仍写 `flaky`；`--strict` 的整组复用，以及 verify 和包单测的按项复用都不取它，重跑。例外是浏览器测试：不带 `--strict` 时可以只跑改过的和红过的 spec（见「复用」），来源仍记 `flaky`，这一轮全绿或真红都一样；`--strict` 整项重跑。标记要整项重跑一遍全绿才摘掉。其余的项红了就是红。

## 记录与签名结果

- 记录 `gate-records/<提交>.txt`（`lib/record.sh`）：`commit`、工具链与环境行、`recorded`、`work`、`release yes|no`、每组一行 `group <组> <指纹> <run|来源记录>`、每项一行 `item <组.项> <退出码> <日志> <run|flaky|来源记录> [包指纹]`（只有 `G8.unit-<包>` 带末列）。发版 verify 按项复用其中 `G8.<verify 项名>`（`tools/release/lib/verify-items.sh` 的 `verify_plan`）。
- 来源是记录，一般指这一项整个取自那份记录，它在那里是 0。`G8.test-browser` 多一种情况：这一轮只跑了一部分 spec，其余取自那份记录。这时那份记录里它可能是红的；这一轮自己红了，退出码不是 0，来源也还是那份记录。分得出来：日志是这一轮自己的，开头 `> playwright test` 那一行写着跑了哪些文件。
- 签名结果 `gate-records/<提交>.result`（`result.mjs`）：纯文本 payload 加最后一行 `signature <base64>`（对 payload 字节的 Ed25519 签名，发版签名私钥）。payload 第一行是类型标记 `polyforge-gate-result/1`，之后是 commit、recorded、release、工具链与环境行的 sha256（不带本机路径）、node/npm/go 版本、每组来源、每项退出码与来源、`result pass|fail`。发版信封只收 JSON 对象的 payload，所以两种签名互相冒充不了（`test/result.test.mjs` 两个方向都测）。
- 核对（`result.mjs verify`，CI 与发版 preflight 同一段代码）：签名对钉住的公钥、标记对、commit 是这个提交、`groups.tsv` 列的组都在（`--release` 时 release 组也要在，且 `release yes`）、每项都是 0（`--release` 时没有一项的来源是 `flaky`，发 dev 版除外）。
- 公钥钉在 `release-public.pem`（发版签名公钥，key id `dev-1a312310322d2bf5`；测试核对它与客户端钉的、发布工具的 `DEV_KEY_ID` 一致）。

## 贴到 GitHub 与 CI

- `post.sh COMMIT`（门禁主机，用 gh 已存的登录）：先用钉住的公钥核对结果，确认 GitHub 已有这个提交（没有就停：先推送），再贴一条提交评论（结果原文在 ```` ```text ```` 块里）和 status `pf-gate`（success/failure，目标是那条评论），最后把这个提交失败的 `gate-verify` 重跑一次。
- CI 的 `gate-verify`（`ci-verify.mjs`）：只在推送 `main` 时跑，读这个提交的评论，取最新一条能验过签、属于这个提交的结果；全 0 且组齐全才绿。推送时结果还没贴，所以它每 10 秒问一次，最多等 `GATE_WAIT` 秒（900），等不到就红；结果晚到时 `post.sh` 会重跑它。

## 发版与批次

1. 拼接升级说明片段的提交 F（`go run ./tools/fragments assemble`）在一个干净的门禁 worktree 里：发 dev 版跑 `pf ops exclusive -- tools/gate/gate.sh --release`；发 rc 和正式版跑 `pf ops exclusive -- tools/gate/gate.sh --release --strict --no-reuse`（整套重跑、不收偶发）。
2. 通过后推送 F（main）；发 rc 和正式版不得有偶发，发 dev 版可以有偶发。
3. `tools/gate/post.sh F`。
4. 直接发版：`tools/release/dev-release.sh …`。preflight 要求 F 有有效的签名结果（`gate_result_check`），verify 按项复用 G8；不等 CI。演练只提示不拒绝。

## 其他文件

- `lib/`：各组用的脚本（`e2e.sh`、`g8.sh`、`pin.sh`、`kit-scripts.sh`、`bins.sh`、`sql-frozen.sh`、`station-env.mjs`）。
- `test/`：`node --test 'tools/gate/test/*.test.mjs'`（Q 的 gate-selftest）：签名结果、CI 核对（假 API：无结果、改过内容、别的提交的结果各红一次）、post.sh（假 gh）、偶发复跑（小仓库里跑整个 gate.sh，假的验收测试）、只跑改过的 spec（同样的小仓库，假的 Playwright）、run.sh 建票（假 pf）。
