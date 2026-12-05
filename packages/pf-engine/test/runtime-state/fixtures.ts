// fixtures.ts — the runtime-state.json seeds the D1a tests run through Go
// (polyforge#286 dev.29 D1a). A seed is any text Go's reader takes; the Go
// tool's restart op (Restart + Persist) turns it into a Go-written file.

/** One record per persisted state, every optional field exercised somewhere. */
export const seedRecords: Record<string, Record<string, unknown>> = {
  running: {
    work_item_id: 'wi_run', project: 'proj', slug: 'proj#7', session_id: 'a'.repeat(64), session_fingerprint: 'fp_run',
    state: 'running', capsule_dir: '/ws/capsules/proj-7', git_dir: '/data/git/wi_run.git', remote_url: 'http://hub:8420/git/wi_run.git',
    clean_pause: false, spawn_n: 4, recover_fails: 1, accepted_at_relaunch: 3, recovery_relaunch: true,
    transcript: 'session/s4.jsonl', bundle_name: 'develop', agent_pid: 4242, agent_started_at: '123456789',
    origin: { kind: 'auto' },
  },
  paused: {
    work_item_id: 'wi_pause', project: 'proj', slug: 'proj#8', session_id: 'b'.repeat(64), session_fingerprint: 'fp_pause',
    state: 'paused', stop_reason: 'paused', capsule_dir: '/ws/capsules/proj-8', git_dir: '/data/git/wi_pause.git',
    remote_url: 'http://hub:8420/git/wi_pause.git', clean_pause: true, spawn_n: 2, recover_fails: 0,
    transcript: '', bundle_name: 'develop', agent_pid: 0, agent_started_at: '', origin: { kind: 'chat', owner: 'Ann <ann&co>' },
  },
  sealing: {
    work_item_id: 'wi_seal', project: 'proj', session_id: 'c'.repeat(64), session_fingerprint: 'fp_seal', state: 'sealing',
    stop_reason: 'wrapped', sealed_push: true, capsule_dir: '/ws/capsules/wi_seal', git_dir: '/data/git/wi_seal.git',
    remote_url: 'http://hub:8420/git/wi_seal.git', clean_pause: false, spawn_n: 9, recover_fails: 0, transcript: 't',
    bundle_name: 'micro', agent_pid: 0, agent_started_at: '',
  },
  recovering: {
    work_item_id: 'wi_rec', project: 'other', session_id: 'd'.repeat(64), session_fingerprint: 'fp_rec', state: 'recovering',
    capsule_dir: '/ws2/capsules/other-1', git_dir: '/data/git/wi_rec.git', remote_url: 'http://hub:8420/git/wi_rec.git',
    clean_pause: false, spawn_n: 1, recover_fails: 2, transcript: '', bundle_name: 'develop', agent_pid: 77,
    agent_started_at: '999', end_note: '', end_head: '',
  },
  end_pending: {
    work_item_id: 'wi_end', project: 'proj', session_id: 'e'.repeat(64), session_fingerprint: 'fp_end', state: 'end_pending',
    capsule_dir: '/ws/capsules/proj-9', git_dir: '/data/git/wi_end.git', remote_url: 'http://hub:8420/git/wi_end.git',
    clean_pause: false, spawn_n: 3, recover_fails: 2, transcript: '', bundle_name: 'develop', agent_pid: 0, agent_started_at: '',
    end_note: 'bounded fail: step check died twice\n"quoted" <tag> & ü 中文  ', end_head: '0123456789abcdef0123456789abcdef01234567',
    end_push_gave_up: true,
  },
  paused_closing: {
    work_item_id: 'wi_pclose', project: 'proj', slug: 'proj#10', session_id: 'f'.repeat(64), session_fingerprint: 'fp_pclose',
    state: 'paused', stop_reason: 'blocked', capsule_dir: '/ws/capsules/proj-10', git_dir: '/data/git/wi_pclose.git',
    remote_url: 'http://hub:8420/git/wi_pclose.git', clean_pause: true, spawn_n: 5, recover_fails: 0, transcript: '',
    bundle_name: 'develop', agent_pid: 0, agent_started_at: '', end_note: 'the owner closed it',
  },
};

/** A seed file: version 1, the named records in order, deliberately in a non-Go layout. */
export function seedText(names: readonly string[]): string {
  return JSON.stringify({ jobs: names.map((n) => seedRecords[n]), version: 1 });
}
