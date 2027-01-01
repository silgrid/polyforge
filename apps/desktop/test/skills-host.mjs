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
  { id: 'skill-authoring', name: '写技能', note: '聊清楚什么时候用，写好技能正文', when: '用户说「帮我建个技能」时用。', text: '# 写技能\n\n和用户聊清楚技能要做什么、什么时候触发，再写正文。' },
  { id: 'automation-authoring', name: '写自动化', note: '聊清楚什么时候跑、怎么去重，写好脚本', when: '用户说「帮我写个自动化」时用。', text: '# 写自动化\n\n和用户聊清楚什么时候跑、按什么编号去重，再写脚本。' },
  { id: 'project-onboarding', name: '接入项目', note: '给仓库配好每张票要跑的检查', when: '用户说「接入这个项目」时用。', text: '# 接入一个项目\n\n1. 先读 CI、脚本和 AGENTS.md。' },
  { id: 'polyforge', name: '用 Polyforge', note: '教 AI 用 pf 命令', when: '要建票、查记忆、发信、看进度时用。', text: '# 用 Polyforge\n\n把用户说的话对应到一条 `pf` 命令。',
    fixed: '不能改：它教 AI 用 pf 命令，要和主机的版本对得上，改了 AI 会跑错命令。' },
  { id: 'polyforge-feedback', name: '反馈问题', note: '把 Polyforge 的问题提给维护者', when: '用户说 Polyforge 有问题要反馈时用。', text: '# 反馈问题\n\n用户同意后才提交。',
    fixed: '不能改：它会把内容发到公开的地方，去掉私人信息、先给你看这几步不能少。' },
];
const officialIds = new Set(official.map(row => row.id));
const officialAt = '2026-12-20 09:30';
const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const gone = [{ error: '这份草稿已经不在了。' }, 404];
const wrongLength = [{ error: '正文须有 1 到 20000 个字。' }, 400];
const lengthFits = text => typeof text === 'string' && text.trim() && Array.from(text).length <= 20_000;
const lineFits = (text, max) => typeof text === 'string' && text.trim() && Array.from(text.trim()).length <= max && !/\p{Cc}/u.test(text.trim());
const changesBetween = (before, after) => ['name', 'when', 'text']
  .filter(part => (before[part] ?? '') !== (after[part] ?? ''))
  .map(part => ({ part, lines: changedLines(before[part] ?? '', after[part] ?? '') }));
const sameSkill = (one, other) => one.text === other.text && (one.name ?? '') === (other.name ?? '') && (one.when ?? '') === (other.when ?? '');

export function createSkills(options = {}, putAway) {
  const { custom = [], conflicts = {}, ...builtinOptions } = structuredClone(options);
  const kept = new Map(official.map(({ id }) => {
    const { versions = [], seen, places, unlinked } = builtinOptions[id] ?? {};
    return [id, { builtin: true, versions, seen, places, unlinked, using: versionNames(versions).at(-1) }];
  }));
  for (const row of custom) {
    const versions = row.versions ?? (row.origin ? [] : [{ at: savedAt, name: row.name, when: row.when, text: row.text }]);
    const official = row.origin ? { at: row.origin.at, name: row.name, when: row.when, text: row.text } : undefined;
    kept.set(row.id, {
      builtin: false,
      versions,
      using: row.origin ? row.using : (row.using ?? versionNames(versions).at(-1)),
      places: row.places,
      unlinked: row.unlinked,
      ...(row.origin && { origin: row.origin, official }),
    });
  }
  const drafts = new Map();
  let freshSerial = 0;

  const officialEntry = id => official.find(row => row.id === id);
  function contentOf(id, version = kept.get(id).using) {
    const skill = kept.get(id);
    if (!version) {
      if (skill.official) return { name: skill.official.name, when: skill.official.when, text: skill.official.text };
      return { text: officialEntry(id).text };
    }
    const found = skill.versions[versionNames(skill.versions).indexOf(version)];
    return skill.builtin ? { text: found.text } : { name: found.name, when: found.when, text: found.text };
  }
  function sharedMarksOf(skill) {
    return skill.versions.flatMap(v => v.shared ?? []);
  }
  function skillView(id) {
    const skill = kept.get(id);
    const cur = contentOf(id);
    const base = skill.builtin ? officialEntry(id) : { id, name: cur.name, note: '', when: cur.when };
    const shared = sharedMarksOf(skill);
    return {
      id, builtin: skill.builtin, name: base.name, note: base.note, when: base.when, text: cur.text,
      ...(skill.using && { version: skill.using }),
      ...(skill.builtin && skill.using && skill.seen && { news: true }),
      ...(base.fixed && { fixed: base.fixed }),
      ...(skill.places && { places: skill.places }),
      ...(skill.unlinked && { unlinked: skill.unlinked }),
      ...(skill.origin && { origin: skill.origin }),
      ...(shared.length && { shared }),
    };
  }
  function isSharedVersion(skill, ver) {
    if (!ver) return false;
    const idx = versionNames(skill.versions).indexOf(ver);
    return Boolean(idx >= 0 && skill.versions[idx].shared?.length);
  }
  function draftView([id, draft]) {
    if (draft.fresh) {
      const untouched = !draft.name.trim() && !draft.slug.trim() && !draft.when.trim() && !draft.text.trim();
      return { id, name: draft.name, slug: draft.slug, when: draft.when, text: draft.text, fresh: true, ...(untouched && { untouched: true }) };
    }
    const skill = kept.get(id);
    const present = contentOf(id);
    const cur = skill.builtin ? { text: draft.text } : { name: draft.name.trim(), when: draft.when.trim(), text: draft.text };
    const shown = skill.builtin ? { id, text: draft.text } : { id, name: draft.name, when: draft.when, text: draft.text };
    if (sameSkill(cur, present) || sameSkill(cur, draft.base)) return { ...shown, untouched: true };
    const began = draft.base.version === skill.using && sameSkill(draft.base, present);
    const next = versionNames([...skill.versions, { at: savedAt }]).at(-1);
    const overwrite = skill.using && began && !isSharedVersion(skill, skill.using) ? skill.using : undefined;
    return { ...shown, ...(!began && { moved: true }), save: { next, ...(overwrite && { overwrite }) } };
  }
  const reply = saved => [{ skills: [...kept.keys()].map(skillView), drafts: [...drafts].map(draftView), ...(saved && { saved }) }];

  function use(id, version) {
    const skill = kept.get(id);
    if (version && !versionNames(skill.versions).includes(version)) return [{ error: '没有这个版本。' }, 404];
    if (!skill.builtin && !skill.official && !version) return [{ error: '没有这个版本。' }, 404];
    skill.using = version;
    if (!version) skill.seen = undefined;
    return reply();
  }
  function open(id) {
    if (id === undefined) {
      const existing = [...drafts].find(([, draft]) => draft.fresh && draftView([draft.id, draft]).untouched);
      if (existing) return reply(existing[0]);
      const freshId = `skill-draft-${++freshSerial}`;
      drafts.set(freshId, { id: freshId, fresh: true, name: '', slug: '', when: '', text: '' });
      return reply(freshId);
    }
    const skill = kept.get(id);
    const cur = contentOf(id);
    if (!drafts.has(id) || draftView([id, drafts.get(id)]).untouched) {
      drafts.set(id, { ...cur, base: { ...cur, version: skill.using } });
    }
    return reply(id);
  }
  function saveFresh(id, overwrite) {
    if (overwrite === true) return [{ error: '新建的还没有版本，不能覆盖。' }, 409];
    const draft = drafts.get(id);
    if (!lineFits(draft.name, 60)) return [{ error: '名字须为一行文字，1 到 60 个字。' }, 400];
    const slug = draft.slug.trim();
    if (!slug || slug.length > 64 || !slugPattern.test(slug)) {
      return [{ error: '调用名只能用小写字母、数字和连字符，1 到 64 个字符，不能以连字符开头或结尾。' }, 400];
    }
    if (!lineFits(draft.when, 1024)) return [{ error: '「什么时候用」须为一行文字，1 到 1024 个字。' }, 400];
    if (!lengthFits(draft.text)) return wrongLength;
    if (officialIds.has(slug)) return [{ error: `调用名「${slug}」和自带技能重名，请换一个。` }, 409];
    if (kept.has(slug)) return [{ error: `调用名「${slug}」和已有自建技能重名，请换一个。` }, 409];
    if (conflicts[slug]?.length) return [{ error: `调用名「${slug}」已被占用（${conflicts[slug].join('、')}），请换一个。` }, 409];
    const versions = [{ at: savedAt, name: draft.name.trim(), when: draft.when.trim(), text: draft.text }];
    kept.set(slug, { builtin: false, versions, using: versionNames(versions).at(-1) });
    return drop(id, slug);
  }
  function save(id, anyway, overwrite) {
    if (!drafts.has(id)) return gone;
    const draft = drafts.get(id);
    if (draft.fresh) return saveFresh(id, overwrite);
    const skill = kept.get(id);
    const view = draftView([id, draft]);
    if (overwrite === true) {
      if (isSharedVersion(skill, skill.using)) {
        return [{ error: '公开过的版本不能覆盖，请存成新版本。' }, 409];
      }
      if (!skill.using || view.moved) {
        return [{ error: skill.using ? '开始编辑以后，在用的内容换过了，不能覆盖。' : '现在用的是官方版本，不能覆盖。' }, 409];
      }
    } else if (view.moved && !anyway) {
      return [{ error: '开始编辑以后，在用的内容换过了，没有保存。' }, 409];
    }
    if (view.untouched) return drop(id, id);
    if (!skill.builtin) {
      if (!lineFits(draft.name, 60)) return [{ error: '名字须为一行文字，1 到 60 个字。' }, 400];
      if (!lineFits(draft.when, 1024)) return [{ error: '「什么时候用」须为一行文字，1 到 1024 个字。' }, 400];
    }
    if (!lengthFits(draft.text)) return wrongLength;
    const nextContent = skill.builtin ? { text: draft.text } : { name: draft.name.trim(), when: draft.when.trim(), text: draft.text };
    if (overwrite === true) {
      const idx = versionNames(skill.versions).indexOf(skill.using);
      skill.versions[idx] = { at: skill.versions[idx].at, ...nextContent };
    } else {
      skill.versions.push({ at: savedAt, ...nextContent });
      skill.using = versionNames(skill.versions).at(-1);
    }
    return drop(id, id);
  }
  function drop(id, saved) {
    if (!drafts.delete(id)) return gone;
    putAway(id);
    return reply(saved);
  }
  function write(id, input) {
    const draft = drafts.get(id);
    if (!draft) return false;
    if (typeof input === 'string') { draft.text = input; return true; }
    if (input.text !== undefined) draft.text = input.text;
    if (input.name !== undefined) draft.name = input.name;
    if (input.slug !== undefined) draft.slug = input.slug;
    if (input.when !== undefined) draft.when = input.when;
    return true;
  }
  function remove(id) {
    if (officialIds.has(id)) return [{ error: '内置的技能不能删除。' }, 400];
    if (!kept.has(id)) return [{ error: '没有这个技能。' }, 404];
    kept.delete(id);
    if (drafts.delete(id)) putAway(id);
    return reply();
  }
  function change({ action, id, text, name, slug, when, version, anyway, overwrite }) {
    if (action === 'draft' && id === undefined) return open(undefined);
    if (action === 'delete') return remove(id);
    const { fixed } = officialEntry(id) ?? {};
    if (fixed) return [{ error: fixed }, 409];
    const draft = drafts.get(id);
    if (action === 'draft-drop') return drop(id);
    if (action === 'draft-save') return save(id, anyway, overwrite);
    if (action === 'draft-change') {
      if (!draft) return gone;
      if (text !== undefined && !lengthFits(text)) return wrongLength;
      write(id, { text, name, slug, when });
      return reply();
    }
    if (!kept.has(id)) return [{ error: '没有这个技能。' }, 404];
    if (action === 'draft') return open(id);
    if (action === 'use') return use(id, version);
    if (action === 'keep') { kept.get(id).seen = undefined; return reply(); }
    return [{ error: '技能请求无效。' }, 400];
  }
  function versionsOf(id) {
    const skill = kept.get(id);
    const names = versionNames(skill.versions);
    const present = contentOf(id);
    if (skill.builtin) {
      const base = { text: officialEntry(id).text };
      return {
        versions: skill.versions.map(({ at, text, shared }, index) => ({
          version: names[index], at, text: { text }, changes: changesBetween(base, { text }),
          ...(shared?.length && { shared }),
        })),
        official: { at: officialAt, text: base },
        ...(skill.seen && { news: changesBetween({ text: skill.seen }, base) }),
      };
    }
    if (skill.official) {
      const base = { name: skill.official.name, when: skill.official.when, text: skill.official.text };
      return {
        versions: skill.versions.map(({ at, name, when, text, shared }, index) => ({
          version: names[index], at, text: { name, when, text }, changes: changesBetween(base, { name, when, text }),
          ...(shared?.length && { shared }),
        })),
        official: { at: skill.official.at, text: base },
      };
    }
    return {
      versions: skill.versions.map(({ at, name, when, text, shared }, index) => ({
        version: names[index], at, text: { name, when, text }, changes: changesBetween({ name, when, text }, present),
        ...(shared?.length && { shared }),
      })),
    };
  }
  const sharePort = {
    take(id, version) {
      const entry = officialEntry(id);
      if (entry?.fixed) return { error: { error: entry.fixed }, status: 409 };
      const skill = kept.get(id);
      if (!skill) return { error: { error: '没有这个技能。' }, status: 404 };
      const idx = versionNames(skill.versions).indexOf(version);
      if (idx < 0) return { error: { error: '没有这个版本。' }, status: 404 };
      const row = skill.versions[idx];
      const name = skill.builtin ? entry.name : row.name;
      const when = skill.builtin ? entry.when : row.when;
      const note = skill.builtin ? entry.note : when;
      return { item: id, name, note, version, content: { name, when, text: row.text } };
    },
    mark(id, version, mark) {
      const skill = kept.get(id);
      const idx = versionNames(skill.versions).indexOf(version);
      const row = skill.versions[idx];
      row.shared = [...(row.shared ?? []).filter(m => !(m.hub === mark.hub && m.hash === mark.hash)), mark];
    },
    install({ content, origin }, as) {
      const slug = (as ?? origin.item).trim();
      if (!slug || slug.length > 64 || !slugPattern.test(slug)) {
        return { error: { error: '调用名只能用小写字母、数字和连字符，1 到 64 个字符，不能以连字符开头或结尾。' }, status: 400 };
      }
      if (officialIds.has(slug) || kept.has(slug) || conflicts[slug]?.length) {
        return { error: { error: `调用名「${slug}」已被占用，请换一个。`, reason: 'taken' }, status: 409 };
      }
      kept.set(slug, {
        builtin: false,
        versions: [],
        using: undefined,
        origin,
        official: { at: origin.at, name: content.name, when: content.when, text: content.text },
      });
      return { id: slug };
    },
    compare(id, incoming) {
      const skill = kept.get(id);
      return {
        news: changesBetween(skill.official, incoming),
        mine: changesBetween(incoming, contentOf(id)),
      };
    },
    adopt(id, incoming, origin) {
      const skill = kept.get(id);
      skill.origin = origin;
      skill.official = { at: origin.at, name: incoming.name, when: incoming.when, text: incoming.text };
      skill.using = undefined;
      skill.seen = undefined;
    },
    keep(id, hash) {
      const skill = kept.get(id);
      skill.origin = { ...skill.origin, seen: hash };
    },
    origin: id => kept.get(id)?.origin,
  };
  return {
    write,
    sharePort,
    editing: id => drafts.has(id),
    route(method, pathname, input) {
      if (pathname === '/api/settings/skills') return method === 'GET' ? reply() : change(input);
      const id = /^\/api\/settings\/skills\/([^/]+)\/versions$/.exec(pathname)?.[1];
      return id && kept.has(decodeURIComponent(id)) && [versionsOf(decodeURIComponent(id))];
    },
  };
}
