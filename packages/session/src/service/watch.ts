import { AcpTranslator, ClaudeTranslator, CodexTranslator, decodePi, PiTranslator } from '../parse/index.ts';
import type { Translator } from '../parse/index.ts';
import {
  CauseModelHung,
  CauseToolHung,
  clockStart,
  fillDefaults,
  judge,
  silenceFor,
  stalestTool,
  Tracker,
} from '../supervise/index.ts';
import type { Harness } from '../store.ts';

export type WatchEvent = 'step.stalled' | 'step.overtime' | 'step.model_wait' | 'step.quota_wait' | 'step.ended';
export type TurnLimits = {
  stallWindowMs?: number; stepTimeoutMs?: number; silenceWindowMs?: number; toolWindowMs?: number; modelErrorGraceMs?: number;
};

export function watchTurn(harness: Harness | 'acp', limits: TurnLimits, notify: (event: WatchEvent, cause?: string) => void) {
  let timer: NodeJS.Timeout | undefined;
  let quota: NodeJS.Timeout | undefined;
  let stalledAt = -1;
  let hungModelAt: number | undefined;
  let hungToolKey: string | undefined;
  let closed = false;
  let awaiting = false;
  let heldAt: number | undefined;
  let heldMs = 0;
  const tracker = new class extends Tracker {
    override errorSeen(text: string) {
      super.errorSeen(text);
      if (!quota && /rate.limit|quota|\b429\b/i.test(text)) quota = setTimeout(() => notify('step.model_wait'), 60 * 60_000);
    }
    override modelOutput(kind: Parameters<Tracker['modelOutput']>[0]) {
      clearTimeout(quota);
      quota = undefined;
      super.modelOutput(kind);
    }
  }(1);
  let translator: Translator;
  switch (harness) {
    case 'pi': translator = new PiTranslator(tracker); break;
    case 'claude': translator = new ClaudeTranslator(tracker); break;
    case 'acp': translator = new AcpTranslator(tracker); break;
    case 'antigravity': translator = new AcpTranslator(tracker); break;
    case 'codex': translator = new CodexTranslator(tracker); break;
    default: {
      const unhandled: never = harness;
      throw new Error(`Unsupported harness protocol: ${String(unhandled)}`);
    }
  }
  let toolMs = 0;
  let modelErrorGraceMs = 0;
  let stallWindowMs = 0;
  let stepTimeoutMs = 0;
  let silenceMs = 0;
  function applyLimits(next: TurnLimits) {
    const filled = fillDefaults({ silenceMs: next.silenceWindowMs, toolMs: next.toolWindowMs, modelErrorGraceMs: next.modelErrorGraceMs });
    toolMs = filled.toolMs;
    modelErrorGraceMs = filled.modelErrorGraceMs;
    silenceMs = silenceFor(filled, translator.granularity());
    stallWindowMs = next.stallWindowMs ?? 30 * 60_000;
    stepTimeoutMs = next.stepTimeoutMs ?? filled.stepTimeoutMs;
  }
  applyLimits(limits);
  tracker.begin({ kind: 'step_started', step: '', spawnN: 1, harness, thresholds: { silenceMs, toolMs, stepTimeoutMs } });

  function judged(s: ReturnType<Tracker['snapshot']>) {
    return awaiting
      ? { ...s, thresholds: { ...s.thresholds, silenceMs: 0, toolMs: 0 }, waiting: false, turnEnded: false, turnError: false, tools: [] }
      : s;
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    clearTimeout(quota);
  }
  function check() {
    if (heldAt !== undefined) return;
    const now = new Date();
    const s = tracker.snapshot();
    const mClock = s.waiting ? Math.max(s.waitingSince!.getTime(), s.lastOutput?.getTime() ?? 0) : undefined;
    const stalest = stalestTool(s);
    const tKey = stalest ? `${stalest.id}:${clockStart(stalest).getTime()}` : undefined;
    if (mClock !== hungModelAt) hungModelAt = undefined;
    if (tKey !== hungToolKey) hungToolKey = undefined;
    const candidate = judged(s);
    const silenced = s.workSignals > 0 && stalledAt === s.workSignals;
    const silenceBound = silenced || (mClock !== undefined && hungModelAt === mClock) ? 0 : candidate.thresholds.silenceMs;
    const toolBound = silenced || (tKey !== undefined && hungToolKey === tKey) ? 0 : candidate.thresholds.toolMs;
    const scoped = silenceBound === candidate.thresholds.silenceMs && toolBound === candidate.thresholds.toolMs
      ? candidate
      : { ...candidate, thresholds: { ...candidate.thresholds, silenceMs: silenceBound, toolMs: toolBound } };
    const verdict = judge(scoped, now, modelErrorGraceMs);
    if (verdict) {
      if (verdict.cause === CauseModelHung) {
        hungModelAt = mClock;
        stalledAt = s.workSignals;
        notify('step.stalled', verdict.cause);
        if (closed) return;
      } else if (verdict.cause === CauseToolHung) {
        hungToolKey = tKey;
        stalledAt = s.workSignals;
        notify('step.stalled', verdict.cause);
        if (closed) return;
      } else {
        close();
        notify(verdict.cause.startsWith('step_timeout_') ? 'step.overtime' : 'step.ended', verdict.cause);
        return;
      }
    }
    const started = s.startedAt.getTime();
    let next = stepTimeoutMs > 0 ? started + stepTimeoutMs : Infinity;
    if (!awaiting) {
      if (s.turnEnded) next = Math.min(next, s.turnEndedAt!.getTime() + modelErrorGraceMs);
      if (!s.externalActive) {
        if (!s.workSignals) next = Math.min(next, started + silenceMs);
        if (stallWindowMs > 0 && stalledAt !== s.workSignals) {
          const stall = (s.lastWork ?? s.startedAt).getTime() + stallWindowMs;
          if (stall <= now.getTime()) {
            stalledAt = s.workSignals;
            notify('step.stalled');
            if (closed) return;
          } else next = Math.min(next, stall);
        }
        if (!(s.workSignals > 0 && stalledAt === s.workSignals)) {
          if (s.waiting && hungModelAt !== mClock) next = Math.min(next, mClock! + silenceMs);
          if (stalest && hungToolKey !== tKey) next = Math.min(next, clockStart(stalest).getTime() + toolMs);
        }
      }
    }
    if (!closed && Number.isFinite(next)) timer = setTimeout(check, Math.max(0, next - now.getTime()));
  }
  check();
  return {
    feed(line: string) {
      if (closed) return;
      translator.feed(line);
      if (harness === 'pi' && line.includes('willRetry') && decodePi(line)?.willRetry) tracker.waitingModel();
      clearTimeout(timer);
      check();
    },
    updateLimits(next: TurnLimits) {
      if (closed) return;
      const startedAt = tracker.snapshot().startedAt;
      applyLimits(next);
      tracker.begin({ kind: 'step_started', step: '', spawnN: 1, harness, startedAt, thresholds: { silenceMs, toolMs, stepTimeoutMs } });
      clearTimeout(timer);
      check();
    },
    waiting() {
      if (closed) return;
      awaiting = true;
      clearTimeout(timer);
      check();
    },
    commandActive(active: boolean) {
      if (closed) return;
      tracker.externalActivity(active);
      clearTimeout(timer);
      check();
    },
    hold() {
      heldAt ??= Date.now();
      clearTimeout(timer);
      clearTimeout(quota);
      quota = undefined;
    },
    heldMs: () => heldMs + (heldAt === undefined ? 0 : Date.now() - heldAt),
    requestStarted() {
      if (closed) return;
      awaiting = false;
      if (heldAt !== undefined) {
        const gap = Date.now() - heldAt;
        tracker.observeTick(new Date(heldAt), gap);
        heldMs += gap;
        heldAt = undefined;
      }
      tracker.waitingModel();
      clearTimeout(timer);
      check();
    },
    progress() {
      const now = new Date();
      const { startedAt, lastWork } = tracker.snapshot();
      const seconds = (at: Date) => Math.floor((now.getTime() - at.getTime()) / 1000);
      return { ageSec: seconds(startedAt), ...(lastWork && { lastWorkAgoSec: seconds(lastWork) }) };
    },
    deadlineCause(budgetMs: number) {
      const now = new Date();
      const s = judged(tracker.snapshot());
      s.startedAt = new Date(now.getTime() - budgetMs);
      s.thresholds.stepTimeoutMs = 0;
      return judge(s, now, modelErrorGraceMs)?.cause;
    },
    failure: () => tracker.snapshot().turnErrText,
    close,
  };
}
