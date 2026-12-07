// The run notes the 「待确认」 specs seed into the fixture host (fixture.mjs `notes`), as GET /api/polyforge/notes answers them.
export const fixtureNotes = [
  { profile: 'public', id: 'win_a1', wi: 'wi_fixture1', slug: 'polyforge#999', goal: '缓存改造', ticketStatus: 'wrapped', kind: 'decision',
    title: '保留旧缓存', body: '新缓存内存翻倍。', evidence: 'go test ./cache → 0', step: 'build', round: 2, notedAt: '2026-12-07T09:00:00Z', state: 'pending' },
  { profile: 'public', id: 'win_a2', wi: 'wi_fixture1', slug: 'polyforge#999', goal: '缓存改造', ticketStatus: 'wrapped', kind: 'risk',
    title: '迁移脚本未覆盖回退', body: '', evidence: '', step: 'build', round: 2, notedAt: '2026-12-07T09:01:00Z', state: 'pending' },
  { profile: 'public', id: 'win_b1', wi: 'wi_fixture2', slug: 'polyforge#1000', goal: '文档整理', ticketStatus: 'canceled', kind: 'question',
    title: '默认端口取哪个', body: '按保守做法用了 8080。', evidence: '', step: 'review', round: 1, notedAt: '2026-12-07T08:00:00Z', state: 'open' },
];
