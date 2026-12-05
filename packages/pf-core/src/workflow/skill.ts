// skill.ts — a step's skill (port of internal/common/workflow/skill.go,
// polyforge#286 dev.29 B1): a markdown file of the lane snapshot,
// `<lane>/skills/<name>.md`, else the shared `_shared/skills/<name>.md`,
// whose body the driver renders into the step's prompt. Its frontmatter
// carries `name` (the file name), `description` and `commands`; a file
// that resolves nowhere, a frontmatter outside that closed set or an empty
// body is WFC-200.

import { goQuote, trimSpace, sortedGo } from '../gostd/text.ts';
import { ScalarNode, SequenceNode, type Node } from '../yaml/index.ts';
import { CodeSkill, type ContractError } from './contract.ts';
import { bytesOf, trimSpaceBytes, type GoStr } from './gofs.ts';
import { join } from '../gostd/filepath.ts';
import { readFile } from '../gostd/fs.ts';
import { decodeDefinition, Loader } from './load.ts';
import { SkillsDir, skillKeys } from './registry.ts';
import { siblingShared, statFails } from './workflow.ts';

/** Skill: one parsed skill file. */
export interface Skill {
  path: string;
  name: string;
  description: string;
  /** the bare names of the scripts the skill runs (null when undeclared) */
  commands: string[] | null;
  /** the prompt text (the `# Skill` section's content) */
  body: GoStr;
}

/** skillPath over an explicit shared tree. */
export function skillPathIn(dir: string, shared: string, name: string): string {
  const own = join(dir, SkillsDir, name + '.md');
  if (!statFails(own, true)) return own;
  const sharedSkill = join(shared, SkillsDir, name + '.md');
  if (!statFails(sharedSkill, false)) return sharedSkill;
  return own;
}

/** SkillPath: the skill file of name for the lane at dir (own, else shared, else own). */
export function skillPath(dir: string, name: string): string {
  return skillPathIn(dir, siblingShared(dir), name);
}

/** A skill file's defect at a dispatch-time read: `.message` is Go's error text. */
export class SkillError extends Error {}

/** readSkill over an explicit shared tree. */
export function readSkillIn(dir: string, shared: string, name: string): Skill {
  const path = skillPathIn(dir, shared, name);
  const raw = readFile(path);
  const { skill, errs } = parseSkill(path, name, raw);
  if (errs.length > 0) throw new SkillError(`${path}: ${CodeSkill}: ${errs.map((e) => e.message).join('; ')}`);
  return skill!;
}

/**
 * ReadSkill reads and judges the skill name of the lane at dir — the
 * dispatch-time read of what load judged. Throws the GoPathError of a
 * missing file (code ENOENT) or a SkillError naming the file's defects.
 */
export function readSkill(dir: string, name: string): Skill {
  return readSkillIn(dir, siblingShared(dir), name);
}

/**
 * parseSkill decodes one skill file and judges it: a frontmatter of the
 * closed key set, name equal to the file's name, a non-empty description,
 * a commands list of command names, and a non-empty body.
 */
export function parseSkill(path: string, name: string, raw: Uint8Array): { skill: Skill | null; errs: ContractError[] } {
  const l = new Loader('', '', false);
  const { root, body, hasFront, err } = decodeDefinition(raw);
  if (!hasFront) {
    l.at(CodeSkill, path, 0, null, '', 'no frontmatter block (a skill declares name, description and commands)');
    return { skill: null, errs: l.errs };
  }
  if (err !== null) {
    l.at(CodeSkill, path, 0, null, '', err);
    return { skill: null, errs: l.errs };
  }
  const off = 1;
  const sk: Skill = { path, name: '', description: '', commands: null, body };
  const keys = new Map<string, Node>();
  const seen = new Set<string>();
  for (let i = 0; i + 1 < root!.content.length; i += 2) {
    const k = root!.content[i]!;
    const v = root!.content[i + 1]!;
    if (seen.has(k.value)) l.at(CodeSkill, path, off, k, k.value, 'duplicate key');
    else if ((skillKeys.get(k.value)?.type ?? '') === '') l.at(CodeSkill, path, off, k, k.value, `unknown key (a skill takes ${sortedGo(skillKeys.keys()).join(', ')})`);
    else keys.set(k.value, v);
    seen.add(k.value);
  }
  const n = keys.get('name');
  if (n === undefined) l.at(CodeSkill, path, off, root, 'name', `the skill declares no name (want ${goQuote(name)})`);
  else if (n.kind !== ScalarNode || n.tag !== '!!str' || n.value !== name) l.at(CodeSkill, path, off, n, 'name', `name ${goQuote(n.value)} is not the skill's file name ${goQuote(name)}`);
  else sk.name = n.value;
  const dn = keys.get('description');
  if (dn === undefined || dn.kind !== ScalarNode || trimSpace(dn.value) === '') {
    l.at(CodeSkill, path, off, dn ?? root, 'description', 'the skill declares no description');
  } else {
    sk.description = dn.value;
  }
  const cn = keys.get('commands');
  if (cn === undefined) {
    l.at(CodeSkill, path, off, root, 'commands', 'the skill declares no commands list (the pre-written commands it runs; [] when none)');
  } else if (cn.kind !== SequenceNode) {
    l.at(CodeSkill, path, off, cn, 'commands', 'want a list of command names');
  } else {
    sk.commands = [];
    cn.content.forEach((c, i) => {
      if (c.kind !== ScalarNode || c.tag !== '!!str' || trimSpace(c.value) === '' || /[ /\\]/.test(c.value)) {
        l.at(CodeSkill, path, off, c, `commands[${i}]`, 'want a command name (one word, no path)');
        return;
      }
      sk.commands!.push(c.value);
    });
  }
  if (trimSpaceBytes(bytesOf(sk.body)).length === 0) {
    l.at(CodeSkill, path, 0, null, '', 'the skill\'s body is empty');
  }
  return { skill: sk, errs: l.errs };
}
