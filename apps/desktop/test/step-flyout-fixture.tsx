import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { JobDispatchChange, JobDispatchStep } from '@polyforge/contract';
import { candidateLabel, stepLabel, WorkStatus } from '@polyforge/ui';
import { runSteps, StepFlyout } from '@polyforge/ui/execution';
import type { StepFlyoutProps } from '@polyforge/ui/execution';
import { StepSettings } from '@polyforge/ui/workspace';
import '../src/renderer/settings-view.css';

// The step flyout beside a panel with a plain row of step buttons: a run sent back once, now in its second review.
const today = new Date();
const at = (hours: number, minutes: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate(), hours, minutes).toISOString();
const header = { steps: [{ id: 'build', run: 'session', budget: '180m' }, { id: 'review', run: 'session', budget: '60m' }, { id: 'sync', run: 'tool:sync', budget: '20m' },
  { id: 'verify', run: 'session', budget: '150m' }, { id: 'publish', run: 'tool:publish' }] };
const changes: [string, StepFlyoutProps['ledger'][number]['change']][] = [
  [at(0, 1), { kind: 'run.opened', lane: { project: 'polyforge', header: { lane: 'develop', ...header } }, settings: {} }],
  [at(0, 2), { kind: 'step.started', step: 'build', session: 'step-build-1', model: 'claude:claude-opus-5-5:high' }],
  [at(0, 20), { kind: 'step.handed_off', session: 'step-build-1' }],
  [at(0, 21), { kind: 'tool.started', tool: 'sync', step: 'sync' }],
  [at(0, 22), { kind: 'tool.done', tool: 'sync', result: { status: 'ff', repos: [{ name: 'polyforge', head: '8c07d5e1111', base: '71bd0e4', status: 'ff' }] } }],
  [at(0, 23), { kind: 'step.started', step: 'verify', session: 'step-verify-1', model: 'pi:fixture/swift' }],
  [at(0, 45), { kind: 'step.handed_off', session: 'step-verify-1' }],
];
const sentBack: typeof changes = [
  [at(0, 46), { kind: 'decision', action: 'rework', target: 'build', why: '3 个阻断问题' }],
  [at(0, 47), { kind: 'step.started', step: 'build', session: 'step-build-2', model: 'pi:fixture/swift' }],
];
const catalogs = { claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'high'] }], pi: [{ id: 'swift', name: 'Fast', provider: 'fixture', efforts: [] }] };

export function StepFlyoutFixture({ renderStep }: { renderStep: (session: string) => ReactNode }) {
  const query = new URLSearchParams(location.search);
  const panel = useRef<HTMLElement>(null);
  const [shown, setShown] = useState<string>();
  const [saved, setSaved] = useState<string[]>([]);
  const ledger = useMemo(() => (query.get('back') === '1' ? [...changes, ...sentBack] : changes).map(([time, change], index) => ({ seq: index + 1, at: time, change })), []);
  const view = useMemo(() => runSteps({ header, ledger, now: Date.parse(at(0, 59)), skip: ['publish'] }), [ledger]);
  const step = view.steps.find(item => item.id === shown);
  // More fallbacks than the panel has room for.
  const backups = Array.from({ length: Number(query.get('backups') ?? 1) - 1 }, (_, index) => `pi:fixture/spare-model-${index}`);
  const [own, setOwn] = useState<Record<string, Partial<JobDispatchStep>>>({});
  const row = (id: string): JobDispatchStep => ({ id, status: 'pending', skippable: true, canOverrideModels: true,
    effective: ['claude:claude-opus-5-5:high', 'pi:fixture/swift', ...backups], source: 'step', ...own[id] });
  const settings = step && <StepSettings client={{ key: 'w', view: async () => ({ wi: 'w', posture: 'running', steps: [row(step.id)] }),
    save: async (id: string, change: JobDispatchChange) => {
      const models = change.action === 'models' ? change.models : undefined;
      setSaved(list => [...list, [id, change.action, ...models ? [models.map(item => item.model).join(',')] : []].join(':')]);
      const chain = models?.map(item => [item.harness, item.model, ...item.effort ? [item.effort] : []].join(':'));
      setOwn(rows => ({ ...rows, [id]: { ...rows[id], ...chain ? { models: chain, effective: chain, source: 'step override' } : { skip: change.action === 'skip' } } }));
      return { changed: true, posture: 'running', published: true, step: row(id) }; } }}
    models={{ catalogs, loading: false, reload: () => {} }} read={{ view: { wi: 'w', posture: 'running', steps: [row(step.id)] }, loading: false, skipped: [], reload: () => {} }}
    step={step.id} readOnly={false} stepLabel={stepLabel} sessionStep={header.steps.find(item => item.id === step.id)!.run === 'session'} />;
  return <main style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) min(420px, 100%)', height: '100dvh' }}>
    <div><button type="button">页面上的按钮</button><output aria-label="已保存">{saved.join(' ')}</output></div>
    <aside ref={panel} aria-label="面板" style={{ borderInlineStart: '1px solid var(--line)' }}>
      {header.steps.map(({ id }) => <button key={id} type="button" data-step={id} style={{ minHeight: 44 }} onClick={() => setShown(id)}>{stepLabel(id)}</button>)}
    </aside>
    {step && <StepFlyout step={step} run={header.steps.find(item => item.id === step.id)!.run} ledger={ledger} waiting={query.get('waiting') === step.id}
      labels={{ stepLabel, workStatus: WorkStatus, candidateLabel }} catalogs={catalogs} settings={settings} renderStep={renderStep} anchor={panel}
      phone={innerWidth < 700} opener={() => panel.current?.querySelector<HTMLElement>(`[data-step="${step.id}"]`)} onClose={() => setShown(undefined)} />}
  </main>;
}
