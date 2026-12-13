import { newClaude, newPi } from '../parse/index.ts';
import { Tracker, judge, fillDefaults } from '../supervise/index.ts';
import type { Harness } from '../store.ts';

export type WatchEvent = 'step.stalled' | 'step.overtime' | 'step.model_wait';
export type TurnLimits = { stallWindowMs?: number; stepTimeoutMs?: number };

// A verdict wakes the scheduler; the session does not decide the step outcome.
export function watchTurn(harness: Harness, limits: TurnLimits, notify: (event: WatchEvent, cause?: string) => void) {
  const tracker = new class extends Tracker {
    override alive() { progress(); super.alive(); }
    override toolStart(...args: Parameters<Tracker['toolStart']>) { progress(); super.toolStart(...args); }
    override toolActive(id: string) { progress(); super.toolActive(id); }
    override toolEnd(id: string, name: string) { progress(); super.toolEnd(id, name); }
    override errorSeen(text: string) {
      super.errorSeen(text);
      if (!quota && /rate.limit|quota|\b429\b/i.test(text)) quota = setTimeout(() => notify('step.model_wait'), 60 * 60_000);
    }
    override modelOutput(kind: Parameters<Tracker['modelOutput']>[0]) {
      clearTimeout(quota);
      quota = undefined;
      progress();
      super.modelOutput(kind);
    }
  }(1);
  const translator = harness === 'pi' ? newPi(tracker) : newClaude(tracker);
  const { stallWindowMs = 30 * 60_000, stepTimeoutMs = fillDefaults({}).stepTimeoutMs } = limits;
  tracker.begin({ kind: 'step_started', step: '', spawnN: 1, harness, thresholds: { stepTimeoutMs } });
  let stall: NodeJS.Timeout | undefined;
  let quota: NodeJS.Timeout | undefined;
  function progress() {
    clearTimeout(stall);
    if (stallWindowMs > 0) stall = setTimeout(() => notify('step.stalled'), stallWindowMs);
  }
  progress();
  const overtime = stepTimeoutMs > 0 ? setTimeout(() => {
    const now = new Date();
    notify('step.overtime', judge(tracker.snapshot(now), now, 0)?.cause);
  }, stepTimeoutMs) : undefined;
  return {
    feed: (line: string) => translator.feed(line),
    failure: () => tracker.snapshot(new Date()).turnErrText,
    close() { clearTimeout(stall); clearTimeout(quota); clearTimeout(overtime); },
  };
}
