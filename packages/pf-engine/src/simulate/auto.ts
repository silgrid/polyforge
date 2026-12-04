// Go: internal/polyforge/simulate/auto.go — the generated scenarios of a lane (`pf workflows simulate --auto`,
// polyforge#286 dev.29 D2e): all green; each gate failing once; each gate with on_fail failing until its rewind
// budget is spent (the owner is asked and does not answer); each skippable step skipped; each human-mergeable step
// done by a person. They carry no expect: a run is ok when it reaches a stop with no engine error and within its
// bounds.

import type { Lane } from '@polyforge/pf-core/workflow';
import { OutcomeFail, type Outcome, type Scenario } from './scenario.ts';

// The generated scenarios' kinds (Scenario.auto).
export const AutoAllGreen = 'all-green';
export const AutoGateFail = 'gate-fail';
export const AutoRewindsExhausted = 'rewinds-exhausted';
export const AutoSkip = 'skip';
export const AutoHuman = 'human';

function generated(name: string, kind: string, part: Partial<Scenario>): Scenario {
  return {
    name, description: '', workItem: { goal: '', body: '', attrs: null }, project: { steps: null }, script: null, expect: null,
    file: '', auto: kind, ...part,
  };
}

function fail(text: string): Outcome {
  return { kind: OutcomeFail, text, owner: '', answer: '', hasAnswer: false };
}

/** Go: Auto — the lane's generated scenarios, in the order above and each kind in step order. */
export function auto(lane: Lane): Scenario[] {
  const out: Scenario[] = [generated('auto:' + AutoAllGreen, AutoAllGreen, {})];
  for (const s of lane.steps) {
    if (s.gate) {
      out.push(generated(`auto:${AutoGateFail}:${s.id}`, AutoGateFail, { script: new Map([[s.id, [fail(`the scenario fails ${s.id} once`)]]]) }));
    }
  }
  for (const s of lane.steps) {
    if (s.gate && s.onFailTarget !== '') {
      const fails: Outcome[] = [];
      for (let i = 0; i < Number(lane.maxRewinds) + 1; i++) fails.push(fail(`the scenario fails ${s.id} until the rewind budget is spent`));
      out.push(generated(`auto:${AutoRewindsExhausted}:${s.id}`, AutoRewindsExhausted, { script: new Map([[s.id, fails]]) }));
    }
  }
  for (const s of lane.steps) {
    if (s.skippable) {
      out.push(generated(`auto:${AutoSkip}:${s.id}`, AutoSkip, { project: { steps: new Map([[s.id, { skip: true, by: '', params: null }]]) } }));
    }
  }
  for (const s of lane.steps) {
    if (s.humanMergeable) {
      out.push(generated(`auto:${AutoHuman}:${s.id}`, AutoHuman, { project: { steps: new Map([[s.id, { skip: false, by: 'human', params: null }]]) } }));
    }
  }
  return out;
}
