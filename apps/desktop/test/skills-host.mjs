import { changedLines, savedAt, versionNames } from './versions-fixture.mjs';

const official = [
  { id: 'ticket-talk', name: '聊票', note: '把想法聊清楚，写成工单',
    when: '想改某个东西、但还没定改成什么样时就用；用户说聊票、拆票、帮我想清楚再建票时也用。已经说清改成什么样的，照常建票。',
    text: '# 聊票\n\n把一件事聊到可以交给别的 AI 独立完成，再写成工单。你不写产品代码。\n\n## 问清\n\n- 事实由你查：代码怎么走、现在是什么行为。\n- 取舍问用户：改变产品行为、删除数据、对外写入。\n\n## 用户说可以跑\n\n用户明确同意才提交。' },
  { id: 'output-format', name: '回复格式', note: 'AI 给你的回复写成什么样', when: '会话里给用户看的每一条回复都用。',
    text: '# 回复格式\n\n- 第一句给结论或下一步，不要开场白。\n- 一条一行，最多十条，最要紧的放最前面。\n- 出错只写原因和怎么改。\n- 文件写路径，不把整个文件贴出来。' },
  { id: 'lane-authoring', name: '写工作流', note: '新建、修改和试跑工作流', when: '新建、复制、修改、校验或试跑工作流时用。',
    text: `# 写工作流\n\n你在写说明，不是在执行这张票。\n\n${Array.from({ length: 30 }, (_, at) => `${at + 1}. 第 ${at + 1} 条要问清的事。`).join('\n')}` },
  { id: 'agent-authoring', name: '写智能体', note: '聊清楚要它做什么，写好提示词', when: '用户说「帮我建个智能体」时用。', text: '# 写智能体\n\n用户说想让它做什么，你来写提示词。' },
  { id: 'project-onboarding', name: '接入项目', note: '给仓库配好每张票要跑的检查', when: '用户说「接入这个项目」时用。', text: '# 接入一个项目\n\n1. 先读 CI、脚本和 AGENTS.md。' },
  { id: 'polyforge', name: '用 Polyforge', note: '教 AI 用 pf 命令', when: '要建票、查记忆、发信、看进度时用。', text: '# 用 Polyforge\n\n把用户说的话对应到一条 `pf` 命令。',
    fixed: '不能改：它教 AI 用 pf 命令，要和主机的版本对得上，改了 AI 会跑错命令。' },
  { id: 'polyforge-feedback', name: '反馈问题', note: '把 Polyforge 的问题提给维护者', when: '用户说 Polyforge 有问题要反馈时用。', text: '# 反馈问题\n\n用户同意后才提交。',
    fixed: '不能改：它会把内容发到公开的地方，去掉私人信息、先给你看这几步不能少。' },
];
const officialAt = '2026-12-20 09:30';
const gone = [{ error: '这份草稿已经不在了。' }, 404];
const wrongLength = [{ error: '正文须有 1 到 20000 个字。' }, 400];
const lengthFits = text => text.trim() && Array.from(text).length <= 20_000;
const changesBetween = (before, after) => before === after ? [] : [{ part: 'text', lines: changedLines(before, after) }];

export function createSkills(options = {}, putAway) {
  const kept = new Map(official.map(({ id }) => {
    const { versions = [], seen, places, unlinked } = structuredClone(options[id] ?? {});
    return [id, { versions, seen, places, unlinked, using: versionNames(versions).at(-1) }];
  }));
  const drafts = new Map();
  const officialText = id => official.find(row => row.id === id).text;
  function textOf(id, version = kept.get(id).using) {
    const { versions } = kept.get(id);
    return version ? versions[versionNames(versions).indexOf(version)].text : officialText(id);
  }
  function skillView({ id, ...row }) {
    const { using, seen, places, unlinked } = kept.get(id);
    return { id, ...row, text: textOf(id), ...(using && { version: using }), ...(using && seen && { news: true }), ...(places && { places }), ...(unlinked && { unlinked }) };
  }
  function draftView([id, { text, base }]) {
    const present = textOf(id);
    if (text === present || text === base.text) return { id, text, untouched: true };
    return { id, text, ...((base.version !== kept.get(id).using || base.text !== present) && { moved: true }) };
  }
  const reply = saved => [{ skills: official.map(skillView), drafts: [...drafts].map(draftView), ...(saved && { saved }) }];

  function use(id, version) {
    const skill = kept.get(id);
    if (version && !versionNames(skill.versions).includes(version)) return [{ error: '没有这个版本。' }, 404];
    skill.using = version;
    if (!version) skill.seen = undefined;
    return reply();
  }
  function open(id) {
    const text = textOf(id);
    if (!drafts.has(id) || draftView([id, drafts.get(id)]).untouched) drafts.set(id, { text, base: { text, version: kept.get(id).using } });
    return reply(id);
  }
  function save(id, anyway) {
    if (!drafts.has(id)) return gone;
    const { text, untouched, moved } = draftView([id, drafts.get(id)]);
    if (untouched) return drop(id, id);
    if (moved && !anyway) return [{ error: '开始编辑以后，在用的内容换过了，没有保存。' }, 409];
    if (!lengthFits(text)) return wrongLength;
    const skill = kept.get(id);
    skill.versions.push({ at: savedAt, text });
    skill.using = versionNames(skill.versions).at(-1);
    return drop(id, id);
  }
  function drop(id, saved) {
    if (!drafts.delete(id)) return gone;
    putAway(id);
    return reply(saved);
  }
  function write(id, text) {
    const draft = drafts.get(id);
    if (draft) draft.text = text;
    return Boolean(draft);
  }
  function change({ action, id, text, version, anyway }) {
    const { fixed } = official.find(row => row.id === id) ?? {};
    if (!kept.has(id)) return [{ error: '没有这个技能。' }, 404];
    if (fixed) return [{ error: fixed }, 409];
    if (action === 'draft') return open(id);
    if (action === 'draft-drop') return drop(id);
    if (action === 'draft-save') return save(id, anyway);
    if (action === 'use') return use(id, version);
    if (action === 'keep') kept.get(id).seen = undefined;
    else if (!drafts.has(id)) return gone;
    else if (!lengthFits(text)) return wrongLength;
    else write(id, text);
    return reply();
  }
  function versionsOf(id) {
    const { versions, seen } = kept.get(id), names = versionNames(versions);
    return { versions: versions.map(({ at, text }, index) => ({ version: names[index], at, text: { text }, changes: changesBetween(officialText(id), text) })),
      official: { at: officialAt, text: { text: officialText(id) } }, ...(seen && { news: changesBetween(seen, officialText(id)) }) };
  }
  return {
    write,
    editing: id => drafts.has(id),
    route(method, pathname, input) {
      if (pathname === '/api/settings/skills') return method === 'GET' ? reply() : change(input);
      const id = /^\/api\/settings\/skills\/([^/]+)\/versions$/.exec(pathname)?.[1];
      return id && [versionsOf(id)];
    },
  };
}
