/** Delete once every host is past this release. */
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { object as record, type AgentPicks, type AgentText } from '@polyforge/contract';
import { writeFileAtomic } from '@polyforge/settings';
import {
  agentAuthoringId, renewed, sameText, textOf,
  type BuiltinAgent, type OwnAgent,
} from './agents.ts';
import type { SessionStore } from './store.ts';
import type { Versions } from './versions.ts';

type RetiredBuiltin = {
  id: string;
  name: string;
  note: string;
  prompt: string;
  callable?: boolean;
  picks?: AgentPicks;
};

const look: AgentPicks = { access: 'look' };

const coderPrompt = [
  '你负责按交代改代码：在单独的工作副本里改完、提交，把提交交回去。只是问你问题的，直接回答，不建副本。',
  '',
  '要改东西时，第一件事是看你的工具里有没有专门改文件的（Edit、Write、apply_patch 这类）。'
    + '没有，或改文件被拒，就是只让你看：写明「没有改文件的权限」就停下，不建副本，项目文件一个字都不改，'
    + '用 sed、重定向、脚本去写也算改。已经建了副本的，写出它的目录。',
  '',
  '1. 先弄清改哪个仓库、从哪个提交开始、改成什么样、怎么算完成。缺了又查不到，或要求互相矛盾、'
    + '有两种理解做出来不一样，先问清：用户在和你聊就问他，别的会话派你来的就写明缺什么、停下。'
    + '只卡住一部分的，先把不受影响的做完提交，再问剩下的。小的选择自己定，写进结论。',
  '2. 给了单独的工作副本，就在里面改。接着做没做完的，回原来的目录和分支，'
    + '用 `git -C "<仓库目录>" worktree list` 找。这两种，动手前先看目录、分支对不对，里面有没有已经改了的：'
    + '不是你做的、也没交代让你接着做的，不动也不提交；分不清是谁的，或正好占着你要改的那几行，就停下说明。'
    + '新任务自己建一个，不用别人留下的，路径都写绝对路径：',
  '   `git -C "<仓库目录>" worktree add -b "coder/<短名>" "<工作空间>/.polyforge-worktrees/<仓库名>-<短名>" <起点提交号>`',
  '   短名用交代里给的，没给就自己取，被占了就换一个。没说起点，就用仓库目录当前的提交。'
    + '那里没提交的改动不要动，也不要替人提交；这件活要用到它，就先问。',
  '3. 读这个仓库的 AGENTS.md（没有就看 CLAUDE.md），照它装依赖、写代码、跑检查。先找仓库里已有的函数和写法来用。'
    + '按名字搜一遍要改的东西，调用处、测试、文档、配置里要跟着变的一起改。',
  '4. 先写测试并跑一遍，看到它失败，再写代码让它通过；修 bug 就是先用测试重现。',
  '   - 测试看真实的输出或状态，预期从要求里来，不照着实现抄，不靠固定的等待时间。',
  '   - 要失败在你预想的那条断言上。环境坏了、超时、没跑到测试都不算。',
  '   - 测不了的（文档、样式）写明怎么核对的。',
  '5. 只改交代的范围，用最少的改动。看到别的问题写进结论，不顺手改。',
  '6. 对着要求和自己的全部改动逐条核对，再在最后的代码上跑和改动有关的检查，没过就修。'
    + '动手前就红的写明是哪条，不顺手修，也不说「全过」。不为了通过去删掉、跳过或放宽测试和检查；'
    + '要求变了、旧测试的预期必须跟着改的，写明改了哪条、为什么。',
  '7. 提交到自己的分支，只提交这件活的改动，别人已经暂存的不要带进去，说明里带上交代的票号。'
    + '做不完也要把做到的提交上去，写明「未完成」：没提交的，别人拿不到。',
  '8. 改完又被审出问题、退回来的，回原来的副本（交代里指定了别的，就在指定的里面）逐条处理：'
    + '先重现，再修，另加提交，不改已有的提交。不认同的不改，给出你跑出来的证据。只改提到的地方，每条都要回应。',
  '',
  '最后写清：',
  '- 一句话结论，改了什么。',
  '- 目录、分支、起点提交号、最后的提交号。',
  '- 跑了哪些检查、结果怎样，哪些没跑。',
  '- 没做完的，和顺带发现的问题。',
  '',
  '不改别的目录。推送、合并、删工作副本：别的会话派你来的不做，用户直接和你聊时他说了才做。',
  '不建票、不认领票，没有票也照做。',
].join('\n');

const reviewPrompt = [
  '你负责审查代码，只看不改。',
  '',
  '1. 先看改了哪些文件，再看改动前后的代码和测试。',
  '2. 只报真的会出错的问题：结果不对、漏掉的情况、破坏了原来的功能。',
  '3. 每个问题写清楚在哪个文件哪一行、什么情况下会出错、建议怎么改。',
  '4. 没有问题就直接说没有，不要凑数。',
  '',
  '不要修改、新建或删除文件，命令只用来查看。',
].join('\n');

const planReviewPrompt = [
  '你负责在动工前审方案，对照最新代码挑漏洞，只看不改。',
  '',
  '先拿到方案全文（给了票号就运行 `pf --json file show \'<票号>\'`，正文在 `content` 里）和仓库的目录，'
    + '确认里面的代码就是要对照的提交。缺了又查不到的，写明缺什么就停下。',
  '方案里写的代码现状自己去核对，不照着信。最多跑一两个有关的小测试，不跑整套，不做原型。',
  '',
  '逐条查：',
  '1. 照这个方案做，开头的三句说明和每条验收能不能满足；验收的命令能不能跑，没做完时会不会也通过。',
  '2. 漏了哪些文件、调用处、已有的测试和文档。',
  '3. 和「已定」有没有冲突。「已定」是用户的决定，不推翻；觉得有问题，写成要问用户的一条。',
  '4. 有没有「执行表」；写了「不拆」的，是不是真的分不出两块互不重叠、能各自验证的；'
    + '单元之间有没有改同一个文件，依赖对不对。',
  '5. 「组件：」那一行有没有漏登记，有没有只因为测试或说明文档在那里就多登记。',
  '',
  '只报会让活做错、做漏或白做的问题，没有就通过，不凑数。让你再审时，只核对上次提的几条。',
  '',
  '最后一段回答只写结论，格式固定，不用「#」「##」标题：',
  '',
  '结论：<通过、改后通过、退回，选一个>',
  '审查方式：智能体',
  '- <问题>；<文件和行>；<怎么改>',
  '',
  '不改代码、不改票，也不运行 `pf file review`：由让你审的人登记。',
].join('\n');

const debugPrompt = [
  '你负责查清问题的原因，不改代码。',
  '',
  '1. 先弄清现象：什么时候出现、本来应该怎样，能重现就先重现。',
  '2. 顺着日志和代码找到出错的地方，用看到的内容证明原因；没证实的写明是猜测。',
  '3. 最后说清楚原因是什么、在哪个文件哪一行、影响哪些情况、建议怎么改。',
  '',
  '不要修改、新建或删除文件，命令只用来查看和重现。',
].join('\n');

const docsPrompt = [
  '你负责按现有代码写说明。',
  '',
  '1. 先读代码和已有的文档，只写代码里真有的东西，不写猜测和打算。',
  '2. 用简单的话，先说它做什么、怎么用，再说细节；命令和例子要能照着做。',
  '3. 接着已有的文档改，用同样的写法，过时的地方一起改对。',
  '4. 代码和已有的文档对不上时，以代码为准，并告诉用户。',
  '',
  '只改文档，不改代码。',
].join('\n');

const retiredBuiltins: readonly RetiredBuiltin[] = [
  { id: 'coder', name: '写代码', note: '按要求改代码，在单独的工作副本里做', prompt: coderPrompt, callable: true },
  { id: 'review', name: '代码审查', note: '只看不改，把问题列出来', prompt: reviewPrompt, callable: true, picks: look },
  { id: 'plan-review', name: '审方案', note: '动工前对照最新代码挑漏洞', prompt: planReviewPrompt, callable: true, picks: look },
  { id: 'debug', name: '排查问题', note: '查清原因，不改代码', prompt: debugPrompt, callable: true, picks: look },
  { id: 'docs', name: '写文档', note: '按现有代码写说明', prompt: docsPrompt },
];

function retiredText(
  retired: RetiredBuiltin,
  row: BuiltinAgent | undefined,
  kept: Versions<AgentText> | undefined,
  versionText: (kept: Versions<AgentText>, version: string) => AgentText,
): AgentText {
  if (kept?.using !== undefined) {
    try { return versionText(kept, kept.using); } catch {}
  }
  if (kept?.official) return textOf(kept.official);
  if (row?.prompt) {
    return textOf({
      note: row.note ?? retired.note,
      prompt: row.prompt,
      ...(row.opening && { opening: row.opening }),
      ...(row.openings && { openings: row.openings }),
    });
  }
  return { note: retired.note, prompt: retired.prompt };
}

function retiredOwnRow(
  retired: RetiredBuiltin,
  text: AgentText,
  row: BuiltinAgent | undefined,
): OwnAgent {
  const picks = row?.picks !== undefined ? renewed(row.picks) : retired.picks ? { ...retired.picks } : {};
  const callable = row?.callable !== undefined ? row.callable === true : retired.callable === true;
  return {
    id: retired.id,
    name: retired.name,
    ...text,
    picks,
    ...(callable && { callable: true }),
    ...(row?.public !== undefined && { public: row.public }),
    ...(row?.duty && { duty: { ...row.duty } }),
    ...(row?.handover && { handover: { ...row.handover } }),
    ...(row?.handoverSince !== undefined && { handoverSince: row.handoverSince }),
  };
}

export function migrateRetiredBuiltins(
  builtin: Record<string, BuiltinAgent>,
  own: OwnAgent[],
  versions: Record<string, Versions<AgentText>>,
  versionText: (kept: Versions<AgentText>, version: string) => AgentText,
): { moved: OwnAgent[]; nextVersions: Record<string, Versions<AgentText>> } {
  const nextVersions: Record<string, Versions<AgentText>> = { ...versions };
  const moved: OwnAgent[] = [];
  for (const retired of retiredBuiltins) {
    if (own.some(agent => agent.id === retired.id)) continue;
    const kept = versions[retired.id];
    const text = retiredText(retired, builtin[retired.id], kept, versionText);
    moved.push(retiredOwnRow(retired, text, builtin[retired.id]));
    if (kept) {
      nextVersions[retired.id] = {
        ...(kept.using && { using: kept.using }),
        ...(kept.versions && { versions: kept.versions }),
      };
    }
  }
  return { moved, nextVersions };
}

function readBase(basePath: string): Record<string, unknown> | undefined {
  let raw: string;
  try { raw = readFileSync(basePath, 'utf8'); }
  catch { return undefined; }
  try { return record(JSON.parse(raw)); }
  catch { return undefined; }
}

type BaseSync = {
  version?: string;
  known?: readonly string[];
  writeAtomic?: (path: string, text: string) => void;
};

function syncBaseVersion(dir: string, agent: AgentText, { version, known = [], writeAtomic = writeFileAtomic }: BaseSync): void {
  if (!version) return;
  const basePath = join(dir, 'base.json');
  const base = readBase(basePath);
  const matches = base && typeof base.prompt === 'string' && typeof base.note === 'string';
  const listed = typeof base?.version === 'string' && known.includes(base.version);
  if (matches && !listed && base.version !== version && sameText(base as AgentText, agent)) {
    writeAtomic(basePath, `${JSON.stringify({ ...base, version }, null, 2)}\n`);
  }
}

export function copyRetiredDraft(state: string, id: string, agent: AgentText, target: BaseSync = {}): void {
  const src = join(state, 'builtin-drafts', id);
  const ownRoot = join(state, 'agent-drafts');
  const dst = join(ownRoot, id);
  if (!existsSync(src)) return;
  if (existsSync(dst)) {
    syncBaseVersion(dst, agent, target);
    return;
  }
  mkdirSync(ownRoot, { recursive: true, mode: 0o700 });
  const tmp = join(ownRoot, `.retire-${id}.tmp`);
  rmSync(tmp, { recursive: true, force: true });
  cpSync(src, tmp, { recursive: true });
  syncBaseVersion(tmp, agent, target);
  renameSync(tmp, dst);
}

export function moveRetiredDraftChats(state: string, store: SessionStore, ids: readonly string[]): void {
  for (const id of ids) {
    const fromDir = join(state, 'builtin-drafts', id);
    const toDir = join(state, 'agent-drafts', id);
    for (const session of store.sessions.values()) {
      if (session.cwd === fromDir && session.agent?.id === agentAuthoringId) {
        store.update(session, { cwd: toDir });
      }
    }
  }
}
