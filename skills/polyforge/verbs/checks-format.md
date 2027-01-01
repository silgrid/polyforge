# checks-format — 检查配置和发版说明的格式 (`pf help checks-format`)

这是这台主机读的检查配置 `.polyforge/verify-scope.conf` 和发版说明 `.polyforge/release-dev.md`。
动手前跑 `pf help checks-format`，不要凭记忆写。

## .polyforge/verify-scope.conf

每个检查一行，按写的顺序跑，命令照抄 CI 的。注释自成一行，`#` 开头，只写为什么。常用的键就这些：

| 键 | 什么时候跑 |
|---|---|
| `fast_gate=<命令>` | 每张票都跑，集成时也跑 |
| `scoped_command=<路径>[,<路径>]\|<命令>` | 这张票改到这些路径时跑；集成时不跑 |
| `full_command=<命令>` | 只在集成时跑（以及判断不出影响范围时） |
| `host_requires=<名字>\|<探测命令>\|<安装提示>` | 不跑；主机没装时，健康检查会提醒。探测命令里不能有 `\|` |

Go、Python、Rust 会自动挑受影响的测试，不用写。这种情况不写 `stack=none`，写了 `scoped_command=` 就不起作用；
根目录有两种清单时（如 `go.mod` 和 `package.json`），要写一行 `stack=<主要的那种>`：`go`、`npm`、`python` 或 `rust`。
Go、Python 自动挑的会带上引用了改动代码的测试目录，命令里没有 CI 的参数和时限。其中有跑得久的目录，写一行 `exclude=<目录>/*`：
每张票不跑它，集成时照跑；别处引用了这个目录的包时不能这样写，
那样每张票都跑全部（Go 的计划里会多出 `no required module` 的提示）。不为它写 `stack=none`，那样每张票都跑全部。

测试要先准备东西才能跑的（`make test` 会装工具、设变量，或要连数据库），不管多久都写 `stack=none`，要跑的检查全用 `fast_gate=` 列。
不然引擎还会自动跑裸的 `go test`、`pytest`、`cargo test`，那几条过不了；只是不写进配置，关不掉它们。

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
- `scoped_command=` 的路径从仓库根目录写起：目录写 `目录/*`（包括下面各层），单个文件写全名。不加 `./`，不用 `**`，逗号后面不加空格。写错不会报错，只是永远不跑。
- 命令要用、但不是每台主机都有的工具（如 pnpm），写一行 `host_requires=`，这台主机装了也写。
- 有两三块互不相干、常常同时改的代码，才写 `component=<名字>|<目录>`（这里只写目录名，不带 `/*`），让不相干的工单能同时跑。

## diagnostics

`diagnostics` 要能解释。`no analyzer`：写了 `stack=none` 且列了检查命令时是正常的；没有配置、又算不出任何检查命令（例如根目录有两种清单且没写 `stack=`）时，合并和完成检查不再当成通过，会在 `pf run check` 和页面上写明「这个仓库没有检查配置」，需补配置或由用户放行。

每次都是全部检查、又写着 `carries:` 的：引擎把 `e2e/`（Rust 是 `tests/`）下的文件都当成了测试套件，又不知道各自管什么。
加一行 `suite_glob=none`，再用 `scoped_command=` 写明改了哪些路径跑哪条。
再看一眼全量计划：没有跑到这条命令的（npm 项目都是这样），同一条命令补一行 `full_command=`，不然集成时不跑。
Rust、Python 默认的 `cargo test`、`pytest` 已经包括它，不要补：补了，默认的全量测试反而没了。

## .polyforge/release-dev.md

仓库里有 `.polyforge/release-dev.md`，`integrate` 的检查全绿后就照着它发这一批的提交；没有就只做检查。正式版不走这里。

- 文件是给代理读的文字，没有固定格式，写清五件事：在哪台机器能做（不满足就不发，照常收尾）、步骤、哪一步先问人、失败怎么退、发完怎么核对。
- 每步一条命令，从仓库根目录跑，写明怎样算成功、会不会改动线上。不带管道和 `&&`，要组合的放进脚本。全部步骤要在两小时内做完。
- 不写密钥。登录信息要已经在那台机器上，步骤里读不到你终端的环境变量。

例子：

```
# 发开发版
能做的机器：`scripts/dev-version.sh check` 退出 0（登录过镜像仓库）。
1. 打包：`scripts/dev-version.sh build`。退出 0，最后一行是版本号。
2. 先问人：给出版本号和 `dist/` 的路径，问「发，还是不发」。
3. 发布（会改动线上）：`scripts/dev-version.sh push`。退出 0 是发好了；退出 3 是这一版已经在线上，也算正常结束。
4. 核对：`scripts/dev-version.sh verify` 退出 0。
失败怎么退：`scripts/dev-version.sh rollback` 退回上一版，跑之前先问人。
要交代的事：版本号和下载地址。
```
