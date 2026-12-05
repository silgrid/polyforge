// The crash tests' child process (polyforge#286 dev.29 D1f): runs one scene operation under the PF_CRASH_AT its
// parent set, so @polyforge/pf-core/crashpoint SIGKILLs it at the named point. argv[2] is a JSON job description.
//   op quarantine: quarantineCapsule(capsuleDir, gitDir)
//   op claim:      prepareCapsule + adoptStaged (the graft of claimScene) for the job

import { adoptStaged, prepareCapsule, quarantineCapsule } from '../../src/runtime/scene/index.ts';
import { newJob, newRuntime, testHost } from './helpers.ts';

interface Spec {
  op: 'quarantine' | 'claim';
  dir: string;
  wi: string;
  capsuleDir: string;
  gitDir: string;
  remote: string;
  bundle: string;
  workflowsDir: string;
  dataDir: string;
}

const spec = JSON.parse(process.argv[2]!) as Spec;
if (spec.op === 'quarantine') {
  await quarantineCapsule(spec.capsuleDir, spec.gitDir);
} else {
  const { r } = newRuntime(spec.dir, { workflowsDir: spec.workflowsDir, dataDir: spec.dataDir });
  const j = newJob(spec.dir, spec.wi, {
    bundleName: spec.bundle,
    capsuleDir: spec.capsuleDir,
    git: { workItemID: spec.wi, capsuleDir: spec.capsuleDir, gitDir: spec.gitDir, remoteURL: spec.remote, username: spec.wi, secret: 'sess' },
  });
  await prepareCapsule(r, null, j);
  await adoptStaged(r, testHost(r), null, j);
}
process.stdout.write('completed\n');
