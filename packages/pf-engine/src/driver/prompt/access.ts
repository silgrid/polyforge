// access.ts — a step's access at its dispatch (polyforge#286 dev.31 AUTH-STEP-RUN; auth-model §2.3, §4.2, OD-WD10;
// workflow-design §7.5). The runtime spawner compiles the access into the harness's arguments (Params.access); this
// file gives the driver's three faces of the same judgment:
//
//   - the record the dispatch's spawn-journal line keeps beside `language`: the access in effect, every key filled
//     from the built-in default, and each value this harness cannot enforce (degraded and recorded, never refused) —
//     read from the same compileStep the spawner runs;
//   - the fact part 1 of the prompt states, so the agent does not retry a refused call over and over;
//   - the restatement a resumed conversation gets when its access changed since the dispatch it continues (the way
//     the pi capability is restated).
//
// Wording is harness-neutral and project-neutral; an undeclared step has no record and no text.

import { canonicalActions, compileStep, expandActions, stepDefaults, type Action, type StepAccess } from '../../../../session/src/access/index.ts';
import type * as capsule from '../../../../execution/src/capsule/index.ts';
import * as harness from '../../../../session/src/harness/index.ts';

/** The access a dispatch runs under as its journal line records it (null: the step declares none). */
export function stepAccessRecord(access: StepAccess | undefined, h: string, capsuleDir: string): capsule.SpawnAccess | null {
  if (access === undefined) return null;
  const compiled = compileStep(access, harness.of(h) === harness.Claude ? 'claude' : 'pi', { capsuleDir });
  const deny = canonicalActions(access.deny ?? []);
  return {
    files: access.files ?? stepDefaults.files,
    network: access.network ?? stepDefaults.network,
    deny: deny.length > 0 ? [...deny] : null,
    degraded: compiled.degraded.length > 0 ? compiled.degraded.map((d) => ({ key: d.key, value: d.value, reason: d.reason })) : null,
  };
}

/** Whether two records state the same access (the degradations follow the harness, which a resume keeps). */
export function sameAccessRecord(a: capsule.SpawnAccess | null | undefined, b: capsule.SpawnAccess | null | undefined): boolean {
  const key = (r: capsule.SpawnAccess | null | undefined) => (r ? JSON.stringify([r.files ?? '', r.network ?? '', r.deny ?? []]) : '');
  return key(a) === key(b);
}

const filesText: Readonly<Record<string, string>> = {
  any: 'files `any` (the file tools may write anywhere)',
  workspace: 'files `workspace` (the file tools write only inside the capsule)',
  'read-only': 'files `read-only` (no edit or write under `repos/`; `artifacts/` stays writable)',
};

const reasonText: Readonly<Record<string, string>> = {
  'step-pi-network-open': 'pi has no web tool, and its shell reaches the network either way',
};

/** The access itself, one clause per key, then what a refusal means and what this harness does not enforce. */
function accessBody(r: capsule.SpawnAccess): string {
  const files = filesText[r.files ?? ''] ?? `files \`${r.files ?? ''}\``;
  const degraded = r.degraded ?? [];
  const networkDegraded = degraded.some((d) => d.key === 'network');
  const network = r.network === 'open'
    ? networkDegraded ? 'network `open`' : 'network `open` (WebFetch and WebSearch are available)'
    : 'network `off` (no web tool)';
  const deny = (r.deny ?? []).length === 0
    ? 'no denied command'
    : 'denied commands: ' + expandActions((r.deny ?? []) as Action[])
      .map((a) => a.action.startsWith('cmd:') ? `\`${a.action}\` (\`${a.globs[0]}\`)` : `\`${a.action}\` (${a.globs.map((g) => '`' + g + '`').join(', ')})`)
      .join(', ');
  let b = `${files}; ${network}; ${deny}. `;
  b += 'A call outside it is refused (on pi the refusal starts with `step access: blocked`): do not retry it or work around it; ' +
    'if the step cannot be finished without it, hand off `blocked` and say what was refused.';
  if (degraded.length > 0) {
    b += '\nNot enforced on this harness: ' +
      degraded.map((d) => `\`${d.key}: ${d.value}\` (${reasonText[d.reason ?? ''] ?? d.reason ?? ''})`).join('; ') + '.';
  }
  return b;
}

/** Part 1's access fact ("" for a step that declares none). */
export function accessFact(r: capsule.SpawnAccess | null | undefined): string {
  if (!r) return '';
  return "Access for this step (the lane's `access`, enforced by the harness): " + accessBody(r);
}

/** A resume's restatement of the access in effect when it differs from the one stated earlier. */
export function accessRestatement(r: capsule.SpawnAccess | null | undefined): string {
  const body = r ? accessBody(r) : 'the built-in default: files `any`, network `off`, no denied command.';
  return "\nThis dispatch's access differs from the one stated earlier in this conversation and replaces it — " + body;
}
