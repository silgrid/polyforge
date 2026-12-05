// yaml.ts — the `pf config set|unset steps.…` writes of a workspace's
// `.polyforge.yaml` (polyforge#286 dev.29 C4; Go:
// internal/polyforge/cli/config_yaml_edit.go runWorkspaceWrite,
// resolveWorkspaceTarget, warnUnmappedStepProject, dirProjects). A step
// write touches only the addressed line of the steps block (pf-core
// yamledit's editStepsYAML); the proposed text is judged by the one strict
// workspace loader before and inside the writer section (F16: the yaml's
// `.polyforge.wlock`); a step write first needs the running station and
// its workflows dir, checked before the file is read.

import { resolve } from 'node:path';
import { ERROR_CODES } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import {
  bundlelessKey, editStepsYAML, editWorkspaceYAMLFile, HostSet, loadWorkspaceYAMLBytes, parseStepKey, pathFor, resolvePath,
  StaleKeyHint, StepLeafBy, StepLeafParams, StepLeafSkip, stepLeafValue,
} from '@polyforge/pf-core/config';
import * as gostd from '@polyforge/pf-core/gostd';
import { LaneSet, UserLanesError } from '@polyforge/pf-core/workflow';
import type { CliContext } from '../../kernel/context.ts';
import { checkExpectation, expectsAbsent, type ConfigExpectation } from './cas.ts';
import { put, sha256Hex } from './common.ts';
import { configDaemon, type ConfigScope } from './scope.ts';
import { loadConfigView } from './view.ts';
import { dirProjects } from '../../shared/mapping.ts';
import { hostLaneCache, installsReader, readDaemonFacts, stepsWritable } from '../../shared/lanes.ts';
import { newProxyClient } from '../../transport/index.ts';

/** The refusal of a yaml created without the caller saying it is absent. */
const absentYAML = 'the workspace yaml is absent; creating it needs --expect-hash absent';

/** Go runWorkspaceWrite: one steps.<project>.<step>.<leaf> set or unset. */
export async function runWorkspaceWrite(cli: CliContext, sc: ConfigScope, set: boolean, pos: readonly string[], exp: ConfigExpectation, wsFlag: string, cwdFlag: string): Promise<void> {
  const key = pos[0]!;
  if (set && pos.length !== 2) throw new Error(`config set ${key}: expected exactly one value`);
  if (!set && pos.length !== 1) throw new Error(`config unset ${key}: expected no value`);
  const sk = parseStepKey(key);
  if (sk === null) throw new Error(`config: unknown workspace key ${gostd.goQuote(key)} (steps.<project>.<step-id>.models|skip|by, or steps.<project>.<step-id>.params.<name>)`);
  const ws = resolveWorkspaceTarget(cli, sc, key, wsFlag, cwdFlag);
  // the station gate comes before anything reads or touches the file: a written step id is checked against its workflows
  const facts = await readDaemonFacts(configDaemon(cli, sc));
  const gate = stepsWritable(facts);
  if (!gate.ok) throw new PfError(ERROR_CODES.ErrCoreUnsupported, `config ${set ? 'set' : 'unset'} ${key}: ${gate.reason}`);
  const workflowsDir = facts.workflowsDir;
  if (set && workflowsDir !== '' && !bundlelessKey(sk.step)) {
    const base = LaneSet.forWorkspace(workflowsDir, ws);
    try {
      checkStepGoverns(key, sk, base);
    } catch (err) {
      // a step only a public workflow the project installed declares (the lane set's third source, review R4): the
      // installs are read — through the station's /aihub proxy, each version from this host's lane cache — only now
      const hub = async () => newProxyClient(cli.hostSocket(), sc.host ? '' : sc.profile); // the Cell configDaemon addresses
      const installed = await installsReader(hub, hostLaneCache(cli.env), { fetch: true })(sk.project);
      if (installed.length === 0) throw err;
      checkStepGoverns(key, sk, new LaneSet(base.builtin, base.user, installed));
    }
  }
  const value = set ? stepLeafValue(key, sk.leaf, pos[1]!) : '';
  const edit = (text: string) => editStepsYAML(text, sk, value, set);
  const path = pathFor(ws);

  // preflight the proposed text before the writer section; an absent yaml is created only when the caller says it is absent
  let old = '';
  let oldExists = true;
  try {
    old = gostd.readGoText(path);
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw new Error(`workspace ${path}: ${gostd.readFileError(path, err).message}`);
    oldExists = false;
  }
  // unsetting a key of a yaml that does not exist writes nothing (no empty file is made)
  if (!oldExists && !set) return;
  if (!oldExists && set && !expectsAbsent(exp)) throw new PfError(ERROR_CODES.ErrCoreConflict, absentYAML);
  loadWorkspaceYAMLBytes(edit(old), path);
  await editWorkspaceYAMLFile(ws, edit, {
    check: (cur, exists) => {
      if (!exists && set && !expectsAbsent(exp)) throw new PfError(ERROR_CODES.ErrCoreConflict, absentYAML);
      checkExpectation(exp, sha256Hex(gostd.encodeGoString(cur)), exists, new Map());
    },
  });
  if (set) warnUnmappedStepProject(cli, ws, sk.project);
}

/**
 * A step key must govern something: a step id of the workspace's lane set
 * (the built-in lanes and its user lanes); a skip a step some lane declares
 * skippable; a by one declared human_mergeable; a param one declared on
 * the step. An unreadable user lane root disables only the user lanes.
 */
function checkStepGoverns(key: string, sk: { step: string; leaf: string; param: string }, set: LaneSet): void {
  const ule = (e: Error | null): UserLanesError | null => (e instanceof UserLanesError ? e : null);
  const ids = set.stepIDs();
  if (ids.error !== null && ule(ids.error) === null) {
    throw new Error(`config set ${key}: the installed workflows are unreadable, so the step id cannot be checked: ${ids.error.message}`);
  }
  if (!ids.ids?.has(sk.step)) {
    const u = ule(ids.error);
    if (u !== null) throw new Error(`config set ${key}: ${gostd.goQuote(sk.step)} is no step of an installed lane, and the workspace's user lanes cannot be read to check it — ${u.message}`);
    throw new Error(`config set ${key}: ${gostd.goQuote(sk.step)} is no step of an installed lane nor of the workspace's user lanes, so the key would govern nothing — ${StaleKeyHint}`);
  }
  if (sk.leaf === StepLeafSkip) {
    const r = set.skippableSteps();
    if (r.error !== null && ule(r.error) === null) throw new Error(`config set ${key}: the installed workflows are unreadable, so the step cannot be checked: ${r.error.message}`);
    if (!r.ids?.has(sk.step)) {
      throw new Error(`config set ${key}: no lane of this workspace declares step ${sk.step} skippable (\`skippable: true\` in its workflow.yaml); a step its lane does not declare skippable cannot be switched off`);
    }
  }
  if (sk.leaf === StepLeafBy) {
    const r = set.humanMergeableSteps();
    if (r.error !== null && ule(r.error) === null) throw new Error(`config set ${key}: the installed workflows are unreadable, so the step cannot be checked: ${r.error.message}`);
    if (!r.ids?.has(sk.step)) {
      throw new Error(`config set ${key}: no lane of this workspace declares step ${sk.step} human_mergeable (\`human_mergeable: true\` in its workflow.yaml); a step its lane does not declare human_mergeable always runs itself`);
    }
  }
  if (sk.leaf === StepLeafParams) {
    const r = set.declaredParams();
    if (r.error !== null && ule(r.error) === null) throw new Error(`config set ${key}: the installed workflows are unreadable, so the param cannot be checked: ${r.error.message}`);
    if (!r.params?.get(sk.step)?.has(sk.param)) {
      throw new Error(`config set ${key}: no lane of this workspace declares the param ${sk.param} on step ${sk.step} (\`params: { ${sk.param}: <default> }\` in its workflow.yaml), so the value would govern nothing`);
    }
  }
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
  put(cli.stderr, `note: project ${gostd.goQuote(project)} is mapped in ${ws} by no Cell of this Host — the steps.${project} keys govern nothing until a Cell maps it there (a [workspace.${gostd.goQuote(ws)}] projects entry)\n`);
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
