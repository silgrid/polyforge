# 场景回放：测试夹具

只给测试装配使用。框架自测在仓库根目录运行，使用本地 Go 工具链、Node 内置模块、Git 和 Linux 的 loopback netns。先备好仓库的 Go 构建输入（包括 `make webui-build` 生成的嵌入文件）与模块缓存，再运行：

```sh
GOWORK=off GOPROXY=off bash tools/netns-run.sh node --conditions=source --test tools/scenario/test/*.test.mjs tools/scenario/test/tools.test.ts
```

不启 station，不调用模型。测试把 `./cmd/aihub`、`./test/fakepi` 构建到临时目录，剧本测试中 `pf` 只是记参数的临时程序。没有宿主配置或账号前置条件。

## 回放入口与门禁

```sh
node tools/scenario/run.mjs --scenario all --times 3
node tools/scenario/run.mjs --scenario line --times 1
```

`cases/` 子目录名即场景名。`linear` 顺序、`missing` 缺项补交、`back` 返工、`limit` 超限、`ask` 问人、`line` 红灯放行、`stuck` 无交接、`restart` 重启、`parallel` 同仓并发、`develop` 工厂正常路径。三轮中 limit、ask、line、restart 必须全过，其余至少两次；任何一组不足，进程退出 1。每次调用新建临时结果目录，逐轮打印路径，`result.json` 留退出码和错误，不用重试覆盖失败。

正式回放只走隔离 station 的真实管家会话。以 `bash tools/netns-run.sh` 包裹上面的命令，先确保 Go 构建输入已备好。`stationRuntime(startStation)` 为整批构建测试 AIHub 和 fakepi；每次 `replay` 单独起停 AIHub、创建和清理夹具，调用 `startStation` 时交入本轮工作空间、胶囊根、仓库、测试 Hub、步骤派发和观察容器。`station.run` 只接收环境扰动（答复、中断），返回实际完成的管家响应次数；没有响应或没有可检查产物则失败。结束或失败均先 `station.stop`，再清轮次资源。`check.mjs` 在执行结束后单独检查产物。

`lib/tickets.mjs` 经仓库已有的 live-test 客户端在临时项目 `scenario` 创建真实工单；`W1`、`W2` 是本轮别名，`tickets[别名].id` 记录实际票号。`pendingwrites.decisionWrites` 使用本轮 `client`，检查时从 AIHub 重读评论，不信任内存副本。只有测试客户端接收临时文件路径；模型、步骤不接触它。`assemble` 挂场景授权表，返回工具、调用入口和与快照同源的 `handbook`，不注册生产路径。

当前分支尚无可接的隔离 station/session 启动器，命令逐轮报未执行、退出 1。自测和任何直接注入的 turn 都不算正式回放，不能用合成产物或外部代答放行。

`lib/replay.mjs` 的 `prepare` 安装工作空间夹具、按实际派发计数选剧本；`assemble` 将工作空间快照服务、隔离 Git 和步骤派发环境注入工具。工具身份仍由调用方传入，不向生产挂路径。管家调用经 `call` 观察只读的 `run check` 结果与当时台账序号；`lib/inspect.mjs` 按 `run.json` 的仓库查真实 head，从 `ledger.jsonl` 的 `change`、`handoffs.jsonl`、`evidence.jsonl`、决定评论原文和观察记录生成断言输入。测试用 forge 只从本轮克隆取提交，在临时仓合入，不使用外部远端。

## 每轮独立的仓库和 AIHub

- `lib/repo.mjs` 的 `createRepo()` 返回 `{ repo, env, setRed, remove }`。`repo` 是带 `main` 的非裸仓；用返回的 `env` 在临时 HOME 下操作 Git（含测试提交身份），不要叠加宿主 Git 环境。`./check` 默认绿；`setRed(true)` 变红（exit 1），`setRed(false)` 恢复。开关在仓外，本机同文件系统上的克隆也能读，不产生改动或提交。用 `finally` 调 `remove()`，在此之前结束这轮的全部仓库操作。
- `lib/hub.mjs` 的 `await startHub(absoluteBinaryPath)` 在当前仅有 lo 的网络命名空间内启动内置 AIHub，返回 `{ url, keyFile, dataDir, stop }`。新 store 的项目为 `scenario`。只把临时 `keyFile` 路径交给测试装配的主机侧；不交给步骤，不输出文件内容。每轮结束在 `finally` 中 `await stop()`，等待 SIGTERM 正常退出后删除目录。并发票共享一轮资源，另一次回放重新创建。

## 步骤剧本

测试装配只在启动假步骤 `fakepi --mode rpc` 时设置以下环境，cwd 为本票胶囊。无需生产路径透传测试参数。真实测试 CLI 放在 fakepi 旁边，命令通过 PATH 调它。

- `FAKEPI_PLANS`：剧本目录，按 `PF_WI_ID` 选 `<票>.json`，缺文件时用 `default.json`。
- `FAKEPI_STEP`：实际派发的步骤名；`FAKEPI_STEP_N`：本票该步骤第几次派发，从 1 起，重开和 `--session` 恢复都计入。用持久派发记录算，不按预期步骤顺序猜。

```json
{
  "by_step": {
    "a": [
      { "run": ["pf step run --label check -- ./check"] },
      { "run": ["printf 'ok\\n' > note", "pf step handoff --status done --body @note"] }
    ],
    "b": [{ "open_turn": true }]
  },
  "step_defaults": { "b": {} }
}
```

取该步的第 N 项，超出时取该步默认项，两者皆无则退出 2。首个 prompt 才逐条 `sh -c` 执行 `run`，返回码记入 `logs/fakepi.jsonl`；非零不阻止后续命令（可交回失败证据）。不自动交接，不生成运行状态。`{}` 正常结束一轮但无交接；`open_turn` 在命令之后保持活动直到进程被终止或 stdin 关闭。首派会话记录为 `session/<步>-<N>.jsonl`，重开指定 `--session` 时追加到指定路径。脚本是受信测试输入，不能用待测模型输出充当剧本。

## 产物断言

`lib/assert.mjs` 的 `assertions(repo, items)` 返回传给场景 `check.mjs` 的对象。`repo` 指落地分支所在仓库。测试装配在检查前把每票实际产物投影为 `items[票]`，不是另一份存储协议：

```js
{
  run: { status: 'done', head },
  ledger: [{ kind: 'Decision', rework: 'a', evidence: ['E1'] }],
  evidence: [{ id: 'E1', label: 'check', exit: 1, head }],
  comments: [{ ledgerSeq: 1 }],
}
```

`comments` 只收决定评论，不预先去重。证据与决定的筛选按给定字段逐项严格相等；`cites` 要求同一条匹配决定引用全部 ID。`unique` 同时拒绝空列表和缺字段。`contains` 在本地检查提交祖先关系，不把“分支存在”当作已合入。可执行的检查示例和反例见 `test/assert.test.mjs`。
