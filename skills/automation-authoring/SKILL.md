---
name: automation-authoring
description: 写自动化：和用户聊清楚自动化任务要做什么、什么时候跑、按什么编号去重，写好 TypeScript 脚本和配置，请用户点「试跑」看过后再自己点保存；也用来修改已有的自动化任务。自动化任务是主机按计划自动执行的脚本，可只执行动作，也可发事件给监听对应 topic 的智能体。用户说「帮我写个自动化」「建一个自动化任务」「有新 PR 时自动叫智能体」「改一下这个自动化脚本」，或「create an automation」「write an automation」「edit my automation」时用；在自动化编辑页的会话里总是用它。不触发：只定时让智能体说一句话（在智能体页设「定时启动」）；建或改智能体（agent-authoring）；建或改技能（skill-authoring）；写或改工作流（lane-authoring）；用户只是想现在直接跑一次命令。
---

# 写自动化

自动化任务由主机按执行计划跑一份 TypeScript 脚本：可以只执行动作不发事件，也可以发事件给监听对应 topic 的智能体。只到点叫智能体说一句话的，在智能体页设「定时启动」；多步流转、验收和交接的流程，用 `lane-authoring` 写工作流。

**在编辑页里**（当前目录有 `main.ts` 和 `automation.json`）：直接改它们，用户在页面的「自动化内容」里马上看到。用户也会在那里自己改，也可能放弃未保存的修改，所以每次动手前、说到现在写了什么之前，都先重新读一遍，别用旧记忆盖掉他的修改。电脑上内容在聊天右边，手机上是另一个标签，所以说「自动化内容」，不说「右边」。

- `main.ts` 是 TypeScript 脚本全文（1 到 20000 字），由主机自带的 Node 跑（ESM，`--experimental-transform-types`，同目录有 `{"type":"module"}` 的 `package.json`）。没有 npm 依赖，只用 `node:` 内置模块和主机已装命令（如 `gh`、`git`）。
- `automation.json` 包含：名称（`name`，一行，1 到 60 字）、说明（`note`，一行，0 到 200 字，可空）、执行计划（`schedule`）、会发出的事件 topic 数组（`topics`，不发事件写 `[]`）、单次超时分钟数（`timeoutMinutes`，可选，1 到 1440 的整数，默认 30）；新建时还有调用名（`slug`，小写字母、数字和连字符，1 到 64 个字符，不能以连字符开头、结尾或连续出现，首次保存后不能改）。`base.json` 是主机记的，不要动。

**在普通会话里**：没有命令行交稿，也不要往主机状态目录写草稿文件。先帮用户聊清要做什么、怎么去重、选哪种计划，给出建议的名称、调用名、计划和脚本要点，然后请他打开左侧栏的「自动化」页：新建就点「新建自动化」，改已有的就点开它再点「编辑」，在编辑页里落稿、试跑和保存。

## 1. 先问清

先跑 `pf help here` 看这台主机已有的智能体、技能、工作流、自动化任务和 topic（细节用 `pf help here <种类> <名字>`）：有现成的就用，没有才新建；写完告诉用户用到了哪些已有的东西。

用户说过的、从聊天和仓库里查得到的，不再问。剩下的**一轮问完**：编号列出，每题一行，后面写推荐答案（聊天栏窄，不用表格），用户回「按推荐」就能开写。

1. 要做什么：只执行动作，还是要发事件给智能体处理。
2. **按什么编号去重（发事件时必须问用户）**：`--id` 决定同一 topic 下什么算同一件事，不能替用户猜。例如每个 PR 只审一次用 PR 链接；每次有新提交再审一次用 `<链接>@<headSha>`。
3. 选哪种执行计划、频率或时间，以及要调用哪些本机工具（确认已在主机登录）。
4. 以后是否准备公开到 AIHub 给别的主机用（会公开就不写本机专属路径）。

## 2. 选执行计划

在 `automation.json` 的 `schedule` 里写清，按场景三选一：

- **重复（`repeat`）**：轮询外部状态或定时执行，最常用。
  - 按分钟：`{ "kind": "repeat", "everyMinutes": 5 }`，只支持 `1`、`5`、`10`、`15`、`30` 分钟（不能同时写 `at`、`everyHours`、`days`）。主机关着时错过的不补跑，开机后从下一刻排起。
  - 按小时、每天、每周几：`{ "kind": "repeat", "at": "09:00", "zone": "Asia/Shanghai" }`，可选 `everyHours`（`1`、`2`、`3`、`4`、`6`、`8`、`12`）或 `days`（1 到 7 的非空、不重复整数数组，如 `"days": [1, 3, 5]`，周一到周日），两者不能同时写。错过超过 60 秒记「那时主机关着」，不补跑。
  - 上一次没跑完会跳过并写明原因；连续失败 3 次提醒用户，不停用。
- **单次（`once`）**：只在指定时间跑一次：`{ "kind": "once", "at": "2027-01-02 09:00", "zone": "Asia/Shanghai" }`。跑完或错过超过 60 秒即停用。
- **持续运行（`continuous`）**：要维持长连接、监听事件流或持续值守时用：`{ "kind": "continuous" }`，主机在就一直跑。

重复和单次默认每次最多跑 30 分钟，可用 `timeoutMinutes` 调整；持续运行没有单次超时。

## 3. 写脚本和发事件

**发事件与去重**：动手前跑 `pf help event` 核对参数，用 `pf event send` 发事件：

```sh
pf event send --topic <topic> --id <编号> --title "<标题>" --data '<JSON>'
```

- **topic 起专门的名字**：按来源和用途命名（如 `github.review`、`ci.failed`），只用 ASCII 字母、数字和 `.` `_` `-`，最多 64 位，同步写进 `automation.json` 的 `topics` 让智能体页直接选择；不要挤在 `default` 里误触发别的监听。
- **一次把看到的都报上来就行，主机去重**：同一 topic 下同一 `--id` 只送一次（事件留 30 天，去重编号从最后一次出现起留 90 天，再次发送会续期），不用在脚本里自己维护已发送列表。
- `--data` 传合法 JSON（最多 16 KB）；用 `execFileSync('pf', [...])` 传参数，避免引号和换行注入。`pf event send` 没发成功会以非零退出，**必须检查退出码**，失败就报错退出，不要推进本地进度。

**进度存 `data/`**：脚本运行时的当前目录里已有 `./data/`，用来存游标、上次时间或运行记录（如 `data/state.json`）。试跑时主机提供临时 `data/` 并在跑完后删除，不会影响正式进度。写入前先写临时文件再 `renameSync`，且只在所有 `pf event send` 成功后才更新进度。

**密钥用各工具自己的登录**：脚本在白名单环境变量下运行，用户自定义环境变量和密钥**传不进去**，也不要把密码或令牌写进脚本。外部认证用各工具自己在主机上的登录状态（如提前运行 `gh auth login`）。

**持续运行的脚本怎么写**：

- 保持常驻（如长连接、事件监听或 `setInterval` / 循环等待）；即便是正常退出（退出码 0），主机也会视为意外退出并从 10 秒起指数退避重启（最长 10 分钟），连续起不来 6 次就停用并提醒。
- 监听 `SIGTERM`（主机停止时先发 `SIGTERM`，2 秒后强杀），收到后关闭连接和定时器并干净退出。
- 只在有变化或出错时输出日志（持续运行日志超 1 MB 会自动轮转）。

## 4. 请用户试跑并保存

**不要自己运行脚本**，请用户在页面上点「试跑」。编辑会话里直接跑脚本也会真的执行外部动作（即便发出的事件按试跑算、不送智能体），所以一律交给用户确认后点「试跑」。

写完先自查：编号规则是否和用户约定一致、topic 是否写进 `automation.json`、失败时是否不会推进 `data/` 进度、持续运行是否处理了 `SIGTERM`、没有硬编码密钥和无用注释。然后向用户说明：脚本做什么、按什么计划跑、用什么编号去重、需要哪个工具已登录。全文在「自动化内容」里，不用整篇再贴。

同一条回复里说完试跑、保存和启用后的衔接（用户点「保存」就会离开编辑页）：

- 点「试跑」会真执行脚本（临时 `data/`，普通脚本最多 5 分钟，持续运行最多 1 分钟），列出这次发出的所有事件，以前送过的标「已送过」，不送智能体也不写正式去重。
- **保存只由用户在页面上点。** 你没有保存的命令，也不要说「已经保存」。保存后默认停用。
- 要智能体处理的，**先**去对应智能体详情页的「监听」里加好同样的 topic、工作空间、项目和「收到后做什么」（需要该智能体自动派发给别的智能体或工作流时再打开「允许直接派发」），**再启用**；否则启用时选「也处理这些」会把首批事件记成「无监听」并占住编号，后加的监听收不到。
- 启用时、或保存已启用的任务时，若最近一次试跑里有未送过的事件，页面都会问「只处理之后的」（默认）还是「也处理这些」。
- 以后可在「历史版本」里对照改动、切回旧版，或公开到 AIHub（公开前确认没有本机路径和私有信息）。

## 5. 修改已有的

先重读 `main.ts` 和 `automation.json`，只改用户提到的地方，其余不动。已有任务的调用名（`slug`）不能改。提醒他先点「试跑」核对，再点「保存」（可选「覆盖」当前版本或保存为「新版本」）。任务已启用时，保存后主机按新配置重排计划或重启持续运行脚本；若最近一次试跑里有未送过的事件，同样会问怎么处理。

## 例子一：只执行不发事件（记录磁盘可用空间）

用户说：「每天早上九点记一下当前分区的可用空间，留最近 30 条记录，不用叫智能体。」

`automation.json`

```json
{
  "name": "每日记录磁盘可用空间",
  "slug": "daily-disk-log",
  "note": "每天检查一次可用磁盘空间并记入 data/disk-log.json",
  "schedule": { "kind": "repeat", "at": "09:00", "zone": "Asia/Shanghai" },
  "topics": []
}
```

`main.ts`

```ts
import { existsSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';

interface Snapshot {
  at: string;
  freeGiB: number;
  totalGiB: number;
}

const logFile = 'data/disk-log.json';
const stats = statfsSync('.');
const toGiB = (blocks: number) => Number(((blocks * stats.bsize) / 1024 ** 3).toFixed(2));
const entry: Snapshot = {
  at: new Date().toISOString(),
  freeGiB: toGiB(stats.bavail),
  totalGiB: toGiB(stats.blocks),
};

const history: Snapshot[] = existsSync(logFile) ? JSON.parse(readFileSync(logFile, 'utf8')) : [];
history.push(entry);
const kept = history.slice(-30);
writeFileSync(`${logFile}.tmp`, `${JSON.stringify(kept, null, 2)}\n`);
renameSync(`${logFile}.tmp`, logFile);
console.log(`${entry.at} free=${entry.freeGiB}GiB total=${entry.totalGiB}GiB kept=${kept.length}`);
```

## 例子二：查新 PR 发事件（请我评审的 PR）

用户说：「每 5 分钟查一次 GitHub 上请我评审的 PR，每个 PR 只触发一次，发事件给代审智能体。」

`automation.json`

```json
{
  "name": "待我评审的 PR",
  "slug": "github-review-prs",
  "note": "每 5 分钟查请我评审的打开 PR，按 PR 链接去重发事件",
  "schedule": { "kind": "repeat", "everyMinutes": 5 },
  "topics": ["github.review"]
}
```

`main.ts`

```ts
import { execFileSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';

interface PullRequest {
  number: number;
  title: string;
  url: string;
  repository: { nameWithOwner: string };
  author: { login: string };
}

const limit = 1000;
const raw = execFileSync(
  'gh',
  [
    'search', 'prs', '--review-requested=@me', '--state=open',
    '--limit', String(limit), '--json', 'number,title,url,repository,author',
  ],
  { encoding: 'utf8' },
);
const prs: PullRequest[] = JSON.parse(raw);

for (const pr of prs) {
  const repo = pr.repository.nameWithOwner;
  const title = `${repo}#${pr.number} ${pr.title}`;
  const data = JSON.stringify({ url: pr.url, repo, number: pr.number, author: pr.author.login });
  execFileSync(
    'pf',
    ['event', 'send', '--topic', 'github.review', '--id', pr.url, '--title', title, '--data', data],
    { stdio: 'inherit' },
  );
}

const stateFile = 'data/last-run.json';
writeFileSync(`${stateFile}.tmp`, `${JSON.stringify({ at: new Date().toISOString(), count: prs.length })}\n`);
renameSync(`${stateFile}.tmp`, stateFile);
if (prs.length >= limit) console.warn(`已达 ${limit} 条上限，可能没查全`);
console.log(`checked ${prs.length} open PRs`);
```
