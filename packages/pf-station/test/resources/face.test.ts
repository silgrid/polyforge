// face.test.ts — the F23 face (polyforge#286 dev.29 E4): compile-time checks that the resources module satisfies
// the ports its consumers hold (K0 driver seams, E2 JobsQueue, pf-core AihubClient as the lease hub), and that the
// module loads.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AihubClient } from '@polyforge/pf-core/aihub';
import type { driver } from '@polyforge/pf-engine/seams';
import type { JobsCell, JobsQueue, SubmitWait } from '@polyforge/pf-station/jobs';
import type { StepCell } from '@polyforge/pf-station/step';
import type { LeaseSnaps } from '@polyforge/pf-station/watch';
import * as resources from '@polyforge/pf-station/resources';
import type { LeaseHub, LeaseHold, LeaseManager, LeaseSnapCache, Leases, ModeCtl, SubmitWaiter, VerifyTicket } from '@polyforge/pf-station/resources';

type Assignable<T, U extends T> = U;

// the three driver ports
export type _IntervalLeases = Assignable<driver.IntervalLeases, Leases>;
export type _IntervalLeasesManager = Assignable<driver.IntervalLeases, LeaseManager>;
export type _IntervalLease = Assignable<driver.IntervalLease, LeaseHold>;
export type _LeaseCycleInfo = Assignable<driver.LeaseCycleInfo, LeaseHold>;
export type _AdmissionTicket = Assignable<driver.AdmissionTicket, VerifyTicket>;
export type _Admission = Assignable<driver.VerifyAdmission, ReturnType<typeof resources.cellAdmission>>;
export type _Forge = Assignable<driver.Forge, ReturnType<typeof resources.cellForge>>;
// E2's queue port and waiter
export type _JobsQueue = Assignable<JobsQueue, ReturnType<typeof resources.jobsQueueOf>>;
export type _SubmitWait = Assignable<SubmitWait, SubmitWaiter>;
export type _ShuttingDown = Assignable<JobsCell['shuttingDown'], ModeCtl['shuttingDown']>;
// E1's lock-check port (Go d.leases.Check)
export type _CheckLease = Assignable<StepCell['checkLease'], Leases['check']>;
// E3's landing-projection cache port (Go d.leaseSnaps)
export type _LeaseSnaps = Assignable<LeaseSnaps, LeaseSnapCache>;
// the production hub is a lease hub
export type _LeaseHub = Assignable<LeaseHub, AihubClient>;

test('resources: the module loads and names its frozen constants', { timeout: 10_000 }, () => {
  assert.equal(resources.daemonStateFile, 'daemon-state.json');
  assert.equal(resources.submitQueueFile, 'submit-queue.json');
  assert.equal(resources.leaseJournalFile, 'landing-leases.json');
  assert.equal(resources.leaseKind, 'landing');
  assert.equal(resources.ErrShuttingDown.message, 'daemon is shutting down (DAEMON-410)');
});
