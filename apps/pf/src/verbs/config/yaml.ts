import { editWorkspaceYAMLFile } from '@polyforge/workspace';
// yaml.ts — the `pf config set|unset steps.…` writes of a workspace's
// `.polyforge.yaml` (polyforge#286 dev.29 C4; Go:
// internal/polyforge/cli/config_yaml_edit.go runWorkspaceWrite,
// resolveWorkspaceTarget, warnUnmappedStepProject, dirProjects). A step
// write touches only the addressed line of the steps block;
// the proposed text is judged by the one strict
// workspace loader before and inside the writer section (F16: the yaml's
// `.polyforge.wlock`); a step write first needs the running station and
// its workflows dir, checked before the file is read.

import { resolve } from 'node:path';
import { ERROR_CODES } from '../../../../../packages/contract/index.ts';
import { PfError } from '@polyforge/kernel';
import { HostSet } from '../../../../../packages/settings/src/index.ts';
import {
  bundlelessKey, editStepsYAML, loadWorkspaceYAMLBytes, parseStepKey, pathFor, StaleKeyHint,
  StepLeafParams, stepLeafValue,
} from '../../../../../packages/workspace/src/index.ts';
import { resolvePath } from '@polyforge/settings';
import { readFileSync } from 'node:fs';
import { byteText, diagnosticString } from '@polyforge/kernel';
import { readError } from '../../shared/input.ts';
import { laneHeaders } from '../../shared/lanes.ts';
import type { CliContext } from '../../kernel/context.ts';
import { checkExpectation, expectsAbsent, type ConfigExpectation } from './cas.ts';
import { put, sha256Hex } from './common.ts';
import { configDaemon, type ConfigScope } from './scope.ts';
import { loadConfigView } from './view.ts';
import { dirProjects } from '../../shared/mapping.ts';
import { readDaemonFacts, stepsWritable } from '../../shared/lanes.ts';

/** The refusal of a yaml created without the caller saying it is absent. */
const absentYAML = 'the workspace yaml is absent; creating it needs --expect-hash absent';

/** Go runWorkspaceWrite: one steps.<project>.<step>.<leaf> set or unset. */
export async function runWorkspaceWrite(cli: CliContext, sc: ConfigScope, set: boolean, pos: readonly string[], exp: ConfigExpectation, wsFlag: string, cwdFlag: string): Promise<void> {
  const key = pos[0]!;
  if (set && pos.length !== 2) throw new Error(`config set ${key}: expected exactly one value`);
  if (!set && pos.length !== 1) throw new Error(`config unset ${key}: expected no value`);
  const sk = parseStepKey(key);
  if (sk === null) throw new Error(`config: unknown workspace key ${diagnosticString(key)} (steps.<project>.<step-id>.models|skip|by, or steps.<project>.<step-id>.params.<name>)`);
  const ws = resolveWorkspaceTarget(cli, sc, key, wsFlag, cwdFlag);
  // the station gate comes before anything reads or touches the file: a written step id is checked against its workflows
  const facts = await readDaemonFacts(configDaemon(cli, sc));
  const gate = stepsWritable(facts);
  if (!gate.ok) throw new PfError(ERROR_CODES.ErrCoreUnsupported, `config ${set ? 'set' : 'unset'} ${key}: ${gate.reason}`);
  const workflowsDir = facts.workflowsDir;
  if (set && workflowsDir !== '' && !bundlelessKey(sk.step)) {
    const lanes = (await laneHeaders(workflowsDir, ws)).filter(l => l.steps.some(s => s.id === sk.step));
    if (!lanes.length) throw new Error(`config set ${key}: ${diagnosticString(sk.step)} is no step of an installed lane nor of the workspace's user lanes, so the key would govern nothing — ${StaleKeyHint}`);
    if (sk.leaf === StepLeafParams && !lanes.some(l => Object.hasOwn(l.params ?? {}, sk.param))) {
      throw new Error(`config set ${key}: no lane of this workspace declares the param ${sk.param} on step ${sk.step} in LANE.md, so the value would govern nothing`);
    }
  }
  const value = set ? stepLeafValue(key, sk.leaf, pos[1]!) : '';
  const edit = (text: string) => editStepsYAML(text, sk, value, set);
  const path = pathFor(ws);

  // preflight the proposed text before the writer section; an absent yaml is created only when the caller says it is absent
  let old = '';
  let oldExists = true;
  try {
    old = byteText(readFileSync(path));
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw new Error(`workspace ${path}: ${readError(path, err).message}`);
    oldExists = false;
  }
  // unsetting a key of a yaml that does not exist writes nothing (no empty file is made)
  if (!oldExists && !set) return;
  if (!oldExists && set && !expectsAbsent(exp)) throw new PfError(ERROR_CODES.ErrCoreConflict, absentYAML);
  loadWorkspaceYAMLBytes(edit(old), path);
  await editWorkspaceYAMLFile(ws, edit, {
    check: (cur, exists) => {
      if (!exists && set && !expectsAbsent(exp)) throw new PfError(ERROR_CODES.ErrCoreConflict, absentYAML);
      checkExpectation(exp, sha256Hex(cur), exists, new Map());
    },
  });
  if (set) warnUnmappedStepProject(cli, ws, sk.project);
}

/**
 * Go warnUnmappedStepProject: notes (stderr, never a refusal) a written
 * step key whose project no Cell on disk maps in the directory ws
 * (polyforge#291 D2).
 */
function warnUnmappedStepProject(cli: CliContext, ws: string, project: string): void {
  let set: HostSet;
  try {
    set = HostSet.load(cli.configPath);
  } catch {
    return;
  }
  if (dirProjects(set).get(resolvePath(ws))?.includes(project)) return;
  put(cli.stderr, `note: project ${diagnosticString(project)} is mapped in ${ws} by no Cell of this Host — the steps.${project} keys govern nothing until a Cell maps it there (a [workspace.${diagnosticString(ws)}] projects entry)\n`);
}

/** Go resolveWorkspaceTarget: --workspace <mapped path> or --cwd <dir inside one> of the scope's file. */
export function resolveWorkspaceTarget(cli: CliContext, sc: ConfigScope, key: string, wsFlag: string, cwdFlag: string): string {
  if (wsFlag !== '' && cwdFlag !== '') throw new Error(`config set ${key}: --workspace and --cwd are mutually exclusive`);
  if (wsFlag !== '') {
    const abs = resolve(cli.cwd, wsFlag);
    const v = loadConfigView(cli, sc);
    if (v.eff.mapping.projectsOf(abs) === null) throw new Error(`config set ${key}: ${abs} is not a mapped [workspace] in cli.toml`);
    return abs;
  }
  if (cwdFlag === '') throw new Error(`config set ${key}: --workspace <path> or --cwd <dir> is required`);
  const abs = resolve(cli.cwd, cwdFlag);
  const v = loadConfigView(cli, sc);
  const ws = v.eff.mapping.matchWorkspace(abs);
  if (ws === '') throw new Error(`config set ${key}: ${abs} is not mapped to a workspace in cli.toml`);
  return ws;
}
