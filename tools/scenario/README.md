# 场景回放：测试夹具

框架自测在仓库根目录运行，使用本地 Go 工具链、Node、Git 和 Linux 的 loopback netns。先备好工作区依赖、Go 构建输入与模块缓存，再运行：

```sh
GOWORK=off GOPROXY=off bash tools/netns-run.sh node --conditions=source --test tools/scenario/test/*.test.mjs tools/scenario/test/tools.test.ts
```

自测不调用模型，不计入回放。测试覆盖临时 AIHub、生产配置写入与步骤 adapter、fakepi 派发和续开、RPC 传输与工具隔离、真实信箱、Git 合入与失败清理。不需要宿主配置或账号。

## 回放入口与门禁

```sh
node tools/scenario/run.mjs --scenario all --times 3
node tools/scenario/run.mjs --scenario line --times 1
```

`cases/` 子目录名即场景名。`linear` 顺序、`missing` 缺项补交、`back` 返工、`limit` 超限、`ask` 问人、`line` 红灯放行、`stuck` 无交接、`restart` 重启、`parallel` 同仓并发、`develop` 工厂正常路径。三轮中 limit、ask、line、restart 必须全过，其余至少两次；任何一组不足，进程退出 1。每次调用新建临时结果目录，逐轮打印路径，`result.json` 留退出码和错误，不用重试覆盖失败。

正式命令从 host 启动，**不要在外层断网**。先备好离线 Go 构建输入并导出 `GOCACHE`、`GOMODCACHE`。需 PATH 中有已登录、默认模型可用的 Pi。`lib/relay.mjs` 只在 host 拉起每个真实管家 Pi 子进程，透传 station 的 RPC 字节流。只有 Pi 自身使用 `PI_CODING_AGENT_DIR`（缺省为调用者的 Pi 目录），HOME、会话目录和 cwd 仍是本轮临时路径。禁用通用工具、自动扩展、上下文文件、技能、MCP 和模板；只加载 `lib/butler.mjs` 的 `pf` 工具，通过本轮 Unix socket 在隔离侧执行受限的生产 CLI argv 或读冻结车道，不给模型提供 shell、任意读文件或 `@文件`。不向 Pi 传入夹具计划、故障点、判卷、结果、站点身份或命令环境。

`lib/isolated.mjs` 在 loopback netns 内用 `stationRuntime(startStation)` 构建测试 AIHub、客户端和 fakepi。每次 `replay` 单独起停 Hub、创建工作空间和本地仓。`lib/tickets.mjs` 注册本地 file URL，在 `scenario` 项目创建 ready 工单，`W1`、`W2` 只是别名。临时 Hub 的引导文件只供测试客户端和生产配置写入器使用。`lib/worker.mjs` 在独立子进程调用生产 `production`，使用真实路由提交，等项目唤醒和 `sessions.turn` 成功完成。步骤经同一站点的步骤 adapter 启动 fakepi，调用生产 `pf step`；生产 Git 工具使用本轮仓和本地 PR 命令端，不连接外部 forge。

`lib/observe.mjs` 观察实际检查结果、台账序号、锁和信箱。模拟用户仅在问人且停票后通过 `/msg/ack` 回复。重启场景在 fakepi 已进入活动轮和 Git 已合入但工具还未返回时分别 SIGKILL 站点，以同一状态重新装配，不代管家决定；并发场景推进本地基线。每轮按 `run.json`、台账、交接、证据、真实提交与重新读取的 AIHub 评论判卷。`observations.json` 和 `events.json` 留下过程记录。未装配、无响应、进程异常或缺产物都失败。`assemble` 的单测装配不参与正式回放。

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
