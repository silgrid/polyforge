# onboard — 给仓库配检查 (`pf help onboard`)

给代码仓库写好检查配置 `.polyforge/verify-scope.conf`，让工单跑的检查和仓库自己的 CI 一致，不多也不少。只写检查配置，不改项目代码、脚本、CI 和工作流。

用户说「接入这个项目」「给这个仓库配检查」「这个项目的工单该跑哪些检查」「为什么每张票都跑全部检查」「健康检查说有仓库没写检查」，或「onboard this project」「set up its checks」时用。不触发：把项目绑定到工作空间（在「设置 › 工作空间」）；写或改工作流（`lane-authoring`）；修某张工单的一条失败检查。

一个仓库一个仓库地做。从 `.repo/<仓库>` 的 `origin` 克隆一份到会话的临时目录，在那里试；不在 `.repo/` 里改。动手前先跑 `pf help checks-format`，不要凭记忆写。

## 1. 先读

- CI（`.github/workflows/` 等）：每次提交和合并前跑哪些命令、用什么版本工具；没有 CI 就看脚本（`package.json`、`Makefile`、`pyproject.toml`），只挑检查用的（格式、类型检查、测试、构建）。
- CI、脚本和测试都没有：只写这门语言自带的编译或语法检查，不往项目里加脚本和测试；给用户看时说明没有测试，建议打开人工合并，并问要不要另建工单补基本测试。
- `AGENTS.md`、`README` 与已有的 `.polyforge/verify-scope.conf`（在上面改，不重写）。
- 发布、部署、上传、要密钥或外部服务才能跑的，不写进检查配置，列给用户看。

## 2. 写最小的配置

先不写配置，按第 3 步两条命令各算一次，看默认检查是什么（已有配置的跳过）。根目录有两种以上清单（如 `go.mod` 加 `package.json`）或一种都没有时，没有配置就一条检查都不跑，必须写配置。

- **默认的就够**：文件里只写一行注释「默认检查和 CI 一致」。
- **全部检查五分钟内跑完**：写 `stack=none`，每条检查一行 `fast_gate=`（用时看 CI 记录，没有就先跑一遍计时）。
- **全部跑完更久**：快的写 `fast_gate=`，慢的写 `full_command=`，能按路径挑的同一条命令再写 `scoped_command=`；多清单仓库和排除目录写法见 `pf help checks-format`。

## 3. 算出计划，逐条跑一遍

在克隆出来的仓库根目录跑：

    pf step plan --base HEAD~1
    pf step plan --base HEAD~1 --tier full

- 每条 `scoped_command=` 路径各试一次：先提交配置，改一个该路径下的文件单独提交，跑 `pf step plan --base HEAD~1` 确认命令出现且 `phase` 是 `scoped`，再 `git reset --hard HEAD~1`。
- `diagnostics` 逐条解释（含义见 `pf help checks-format`）。
- 把 `commands` 里的每一条在它的 `cwd` 照 `argv` 原样跑一次，记下结果和用时；超过一分钟的开跑前先告知用户。
- 缺工具时只给安装命令，不自己装；原本就失败的检查不写进去，也不顺手修，告诉用户。

## 4. 给用户看，问一次

列出检查表（检查 / CI 里有吗 / 什么时候跑 / 结果和用时），接着写：CI 里有但未写入的原因、整份配置、原本就失败的检查、以及哪些检查只在全量检查（`--tier full`）时才跑、不会在每张工单合并前自动跑。

顺便给两项主机项目设置建议（「工作流」页 ›「按项目单独设置」，由用户自己改）：刚接入或合并前必须有人看的，建议打开人工合并；每一步的模型先不设。

最后问一句：「我在会话里建一张工单提交这份配置，可以吗？」

## 5. 提交

用户说可以才做，按仓库的 `AGENTS.md`：

- 建一张 `--bundle session` 的工单并执行 `pf submit <工单> --session`（步骤见 `pf help submit --full`）；
- 把试好的配置放进这张工单自己的代码副本，只提交 `.polyforge/verify-scope.conf`；推送、开 PR、合并前再问；
- 合并后更新 `.repo/<仓库>`，健康检查就不再列出它。
