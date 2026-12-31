# 发开发版

集成全绿后照这份发到 dev 频道；人手工发也照它。正式版和 rc 不走这里，步骤见 `tools/gate/README.md`「发版与批次」：发之前的那一轮完整检查要加 `--release --strict --no-reuse`，整套重跑、不收偶发。开发版不要求。
命令都在仓库根跑，提交是全绿的那个，下面写作 <提交>。标「线上」的几步会改动外面，失败了不要重跑，先看「失败怎么办」。
发的就是这个提交，主干有了新提交也不换。

## 这台机器能不能发

    sh -c "$(jq -r '.capabilities[] | select(.id == "release-env").check' .polyforge/capabilities.json)"

不是 0：这台主机没有发布配置。记「没发：不是发布机」，到此结束，不用问。

## 步骤

1. 贴检查结果：`tools/gate/post.sh <提交>`。输出里写 `<提交> success`。写 `failure` 或报没有结果，就是没全绿，停。
2. 打包，约 2 分钟：`tools/release/dev-packages.sh <提交>`。退出 0，末行 `OUT-READY <版本> <OUT>`。下面的 <版本>、<OUT> 都照抄这一行。
3. 试发：`tools/release/dev-release.sh dev-publish --from <OUT> --commit <提交> --dry-run`。
   应用默认不发。这一批的票里写明「要发应用」的，加上 `--apps <名字,…>`，名字是 `mac`、`linux-client`、`windows-client`、`android`。
   - 退出 0：看开头两行。「这次发」是这次要发的；「有变化、这次不发」是攒着的应用，后面写着要带上时加什么参数。
   - 退出 1，写着「内容没有变化」：没有东西可发，记「没发：没有变化」，算做完，不用问。后面列出的应用接着攒。
   - 其他：失败。
4. 演练，约 5 分钟：`tools/host-drills/run.sh <OUT>`。退出 0。同时跑「最新的 Codex」那一节。
5. 定要不要带应用，再问人，见下面两节。定下来的应用和第 3 步写的不一样，先照新的再试发一次。
6. 线上，发布，约 5 分钟：`tools/release/dev-release.sh dev-publish --from <OUT> --commit <提交>`，要带应用就加上和试发一样的 `--apps`。退出 0，末行写着「已发布到频道 dev」。
7. 线上，推版本标签：试发的「这次发」里有 `aihub` 才做，`git push origin v<版本>`。
8. 核对线上：

       curl -fsS https://dl.polyforge.silgrid.ai/channels/dev/index.json | jq -e '.payload | @base64d | fromjson | .version == "<版本>"'

   退出 0。
9. 交代要关的票，见「关票」。

## 最新的 Codex

Codex 几乎每周更新，用户点「更新到最新版」就会装上，检查里又没有它。每次发版前用当时最新的跑一遍，约 1 分钟，要能上网，下载约 417 MB。连的是本机的假模型，不用账号，不碰 `~/.codex`：

    D=$(mktemp -d)
    npm install --prefix "$D" --ignore-scripts --no-audit --no-fund @openai/codex@latest
    PF_STATION_CODEX_TEST_REAL=1 PF_STATION_CODEX="$D/node_modules/.bin/codex" node --conditions=source --import=./tools/unit-env.mjs --test apps/station/test/session/codex.native.test.ts

退出 0，没有跳过的。跑完删掉 `$D`。红了先修再发；来不及修，就在第 5 步问的时候写明，并在这一版的说明里写「先别把 Codex 更新到最新版」。

## 要不要带应用

满足一条就带，点名哪个发哪个，不把攒着的一起带上。Mac、Linux、Windows 应用是同一份代码，理由是桌面公共代码时三个一起点。

1. 票里写明了这次要发哪个应用：修的是应用自己的问题，或新功能要用到。下载文件、开新窗口、系统权限、安卓的浏览器内核这类，页面不经过接口就在用应用的本事，只能靠票里写明。
2. 主机页面和应用之间的接口多了东西。看这条命令，<线上那版的提交> 在第 4 步输出的第一行（旧主机的版本和提交）：

       git diff <线上那版的提交>..<提交> -- packages/ui/src/kit/page-bridge.ts apps/desktop/src/shared/client-app-bridge.ts apps/desktop/src/shared/native-remote-bridge.ts apps/desktop/src/shared/native-remote.ts apps/desktop/src/shared/aihub-upgrade.ts apps/desktop/src/shared/linux-sandbox.ts apps/desktop/test/host-page-calls.ts

   有输出就读一遍：接口多了一个函数、多了一个参数，就必须带，不管页面这次用没用；只是改注释、搬家、删东西，不用带。
   它只看接口的写法，看不到第 1 条说的那些，也看不到从别的包借来的类型（例如主机状态）。
   安卓应用反过来也认主机的页面，靠 `data-pf-boot`、`__pfFatal` 和 `#root` 判断打开了没有：改了这几样，也要带安卓。

两条都没有就不带。只看主机这一段提交就够：接口每次多了东西都当场带上应用，线上的应用就不会落后。
页面不检查应用有没有某个函数，旧应用没有时轻则按钮报错，重则整页空白，版本号也拦不住太旧的应用。所以接口多了东西的那一版必须带应用；页面用到它时，升级说明里写「先更新应用，再升级主机」。

### 带 Windows 应用之前

点了 `windows-client`，要发的提交上 `pf windows` 必须有一次是绿的：

    gh run list --commit <提交> --json workflowName,status,conclusion --jq '[.[] | select(.workflowName == "pf windows")]'

| 看到的 | 怎么办 |
|---|---|
| 有一次 `conclusion` 是 `success` | 可以带 |
| 还在跑 | 等它完 |
| 有红的，没有绿的 | 这次不带 `windows-client`，修好再说 |
| 一次都没有，主干还停在这个提交 | `gh workflow run pf-windows.yml --ref main` 起一次，等它完 |
| 一次都没有，主干已经往前走了 | 这次不带，留到下一次。再起一次跑的是新提交，证明不了要发的这个 |

接口多了东西、必须三个一起带，而 Windows 带不了时，这次发布停下来问人，不要只带两个。

## 先问人

只问一次，在第 5 步。一条里写全：

- 要发的版本号；这次发哪几样（主机、Mac 应用、Linux 应用、Windows 应用、安卓应用、共享 AIHub）；带哪个应用、为什么；攒着的是哪几个。带 Linux、Windows 或安卓时写明要自己下载重装；
- 带哪些改动：`git log --first-parent --oneline <线上那版的提交>..<提交>`，提交号在第 4 步输出的第一行（旧主机的版本和提交）。按票写成人看得懂的几句，不贴提交列表；
- 带应用时，写上它攒了什么。改了应用的票在升级说明里写「随下一个应用版本生效」，用线上那个应用版本号里的日期去搜。版本号里的 `20261228` 要写成 `2026-12-28T00:00Z`，照抄会查不到东西也不报错。同一天发过几版会多列几条，按票核对：

      git log --since='<年-月-日>T00:00Z' -G'随下一个应用版本生效' --format= --name-only -- docs/upgrade.d | sort -u

- 有 `aihub` 时，写明会推 `v<版本>` 标签；
- 还开着、发完要关的票，怎么查见「关票」。

选项：「发」（推荐）、「不发」。不发就到此结束，下一批会带上这些改动。

## 失败怎么办

第 6 步的输出每走一步打印一行 `[n/4] <步名>`，看最后一行就知道停在哪。

| 停在哪 | 线上变了吗 | 怎么办 |
|---|---|---|
| 1～4 | 没有 | 报告哪一步、退出码、日志目录。演练没过就是新版有问题，或演练脚本过时了，都不能跳过 |
| 6，退出 10 | 换过，已自动退回上一版 | 报告，不重发 |
| 6，还没到 `publish-vm`（另一次发布占着、输入检查没过、停在 `stage` 或 `rehearse`） | 没有 | 报告，不重发 |
| 6，停在 `publish-vm` 或 `prune-vm`，退出码不是 10 | 看第 8 步的命令：还是旧版就没变；已是新版就是上线了、收尾没做完 | 把看到的版本、最后几行报错和它打印的续跑命令写进问题，由人决定。写着「需要人工处理」的原样转告 |
| 6 报「--from 目录不存在」或「不比开发频道已有版本新」 | 没有 | 等答复太久：包被清掉了，或别人先发了。报告；要发就从第 2 步重打，再问一次 |
| 7、8 | 新版已经在线上 | 报告，由人决定 |

## 关票

走工作流的票合入时已经自己关了。只看这一批里还开着的，多半是会话里做的。只差应用那一部分的照常关，其他只上了一部分的不关。
票号取自第 5 步那条 `git log` 的标题，一张张看状态：步骤里用 `pf step hub get <票>`，手工用 `pf file show <票>`。
步骤里关不了：票号和命令写进提问、交接和 `artifacts/integrate/dev-release.md`，由会话一张接一张跑：

    pf submit <票> --session --approve
    pf wrap <票>

## 手工发，提交还没进主干

完整检查 `tools/gate/run.sh` 退出 0 才往下做。先跳过第 1 步。第 5 步问的时候写明「会推主干」，答「发」以后先推主干，再做第 1 步，然后发布。推不上去就是主干动过，合进来重新跑完整检查：

    git push origin <提交>:refs/heads/main
