---
name: project-onboarding
description: 项目接入：让一个代码仓库用上 Polyforge 的工作流。读它的 CI、脚本和 AGENTS.md，写好检查配置 `.polyforge/verify-scope.conf`，真跑一遍，给用户看过再提交。用户说「接入这个项目」「给这个仓库配检查」「这个项目的工单该跑哪些检查」「为什么每张票都跑全部检查」「健康检查说有仓库没写检查」，或「onboard this project」「set up its checks」时用。不触发：把项目绑定到工作空间（在「设置 › 工作空间」）；写或改工作流（lane-authoring 技能）；某张工单的一条检查失败了要修。
---

# 接入一个项目

目标：工单跑的检查和这个项目自己的 CI 一致，不多也不少。只写配置，不改项目的代码、脚本和 CI，不改工作流。
一个仓库一个仓库地做。从远端（`.repo/<仓库>` 的 `origin`）克隆一份到会话的临时目录，在那里试；不在 `.repo/` 里改。

## 1. 先读

- CI（`.github/workflows/` 等）：每次提交和合并前跑哪些命令，用什么版本的工具；
- 没有 CI 就看脚本：`package.json` 的 scripts、`Makefile`、`pyproject.toml`。
  只挑检查用的（格式、类型检查、测试、构建），启动服务和生成文件的不算；
- `AGENTS.md`、`README`：怎么测、怎么提交、有什么规矩；
- 已有的 `.polyforge/verify-scope.conf` 和它的注释：在上面改，不重写。

发布、部署、上传、要密钥或外部服务才能跑的，不写进来，列给用户看。

## 2. 写最小的配置

先不写配置，按第 3 步的两条命令各算一次：列出来的就是默认检查。已经有配置的，不用算这一次。

每个检查一行，按写的顺序跑，命令照抄 CI 的。注释自成一行，`#` 开头，只写为什么。常用的键就这些：

| 键 | 什么时候跑 |
|---|---|
| `fast_gate=<命令>` | 每张票都跑，集成时也跑 |
| `scoped_command=<路径>[,<路径>]\|<命令>` | 这张票改到这些路径时跑；集成时不跑 |
| `full_command=<命令>` | 只在集成时跑（以及判断不出影响范围时） |
| `host_requires=<名字>\|<探测命令>\|<安装提示>` | 不跑；主机没装时，健康检查会提醒 |

按下面三种情况选：

- **默认的就够**（Go 项目常见，CI 只有编译、静态检查和测试）：文件里只写一行注释「默认检查和 CI 一致」。
- **全部检查五分钟内能跑完**：每张票都跑全部。先写一行 `stack=none`，每条检查一行 `fast_gate=`。
  用时看 CI 的记录；没有就先逐条跑一遍计时。
- **全部跑完要更久**：快的写 `fast_gate=`；慢的写 `full_command=`，其中能按路径挑的，同一条命令再写一行 `scoped_command=`。
  Go、Python、Rust 会自动挑受影响的测试，不用写。这种情况不写 `stack=none`；
  根目录有两种清单时（如 `go.mod` 和 `package.json`），要写一行 `stack=<主要的那种>`：`go`、`npm`、`python` 或 `rust`。

例子，全部检查两分钟的 pnpm 项目：

```
# 和 CI 一致；全部两分钟，每张票都跑。
stack=none
host_requires=pnpm|command -v pnpm|npm install -g pnpm@10
fast_gate=pnpm install --frozen-lockfile
fast_gate=pnpm run typecheck
fast_gate=pnpm run build
```

容易错的地方：

- 写了一条 `fast_gate=`，默认检查里每张票都跑的那几条就全部不用了，**包括装依赖**；
  写了一条 `full_command=`，默认的全量测试也不用了。还要的，自己写上。
- 检查从干净的代码开始跑，第一条要先装依赖（`npm ci`、`pnpm install --frozen-lockfile`、`yarn install --frozen-lockfile`）。
- `scoped_command=` 的路径从仓库根目录写起：目录写 `目录/*`（包括下面各层），单个文件写全名。不加 `./`，不用 `**`。写错不会报错，只是永远不跑。
- 命令要用、但不是每台主机都有的工具（如 pnpm），写一行 `host_requires=`，这台主机装了也写。
- 有两三块互不相干、常常同时改的代码，才写 `component=<名字>|<目录>`（这里只写目录名，不带 `/*`），让不相干的工单能同时跑。

## 3. 算出计划，逐条跑一遍

在这份代码的根目录：

    pf step plan --base HEAD~1
    pf step plan --base HEAD~1 --tier full

第一条是每张票跑的，第二条是集成时跑的。它们只打印计划。

- 每一行 `scoped_command=` 都要亲眼看到它出现在计划里，没看到的不算写好。挑一个改过它路径的提交来算：
  `pf step plan --base "$(git log -1 --format=%H -- <路径>)~1"`。
- `diagnostics` 要能解释。`no analyzer`：写了 `stack=none` 时是正常的；没写，就是根目录有两种清单（要写 `stack=`），或一种都没有（每张票都跑全部）。
- 每次都是全部检查、又写着 `carries:` 的：引擎把 `e2e/` 下的文件都当成了测试套件，又不知道各自管什么。
  加一行 `suite_glob=none`，再用 `scoped_command=` 写明改了哪些路径跑哪条。
- 把 `commands` 里的每一条在它的 `cwd` 照 `argv` 原样跑一次，记下结果和用时。
- 缺工具：把安装命令告诉用户，不自己装；装好再接着跑。
- 项目现在就有失败的检查：不写进去，也不顺手修，告诉用户。

## 4. 给用户看，问一次

| 检查 | CI 里有吗 | 什么时候跑 | 结果和用时 |
|---|---|---|---|

表后面写：CI 里有、但没写进来的，每条一个原因；整份配置；现在就失败的检查；
**改到哪些路径时，合并前不会跑哪些检查**（只在集成时跑）。
再说三项项目设置怎么选（「设置 › AIHub › 项目」）。只给建议，由用户自己改：

- **人工合并**（在合并那一步）：默认检查通过就自动合并。刚接入，或合并前必须有人看的，建议打开。
- **就绪就开跑**：默认关，提交了才跑。先关着，跑顺两三张票再开。
- **每一步的模型**：不设就用主机的默认。先不设。

最后问一句：「我在会话里建一张工单提交这份配置，可以吗？」

## 5. 提交

用户说可以才做，按仓库自己的规矩（`AGENTS.md`）：

- 建一张 `--bundle session` 的工单，`pf submit <工单> --session`，步骤见 polyforge 技能的 `verbs/submit.md`；
- 把试好的配置放进这张工单自己的代码副本，只提交 `.polyforge/verify-scope.conf`。推送、开 PR、合并前再问；
- 合并后更新 `.repo/<仓库>`，健康检查就不再列出它。告诉用户：下一张工单就按这份检查跑。
