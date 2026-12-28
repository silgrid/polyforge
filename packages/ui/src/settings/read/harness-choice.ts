import { candidateHarnesses, harnessFacts, harnessUsable } from '@polyforge/contract';
import type { Availability, Harness } from '@polyforge/contract';
import { installationLabels } from '../../models/useHarnessSetup.ts';
import type { HarnessSetup } from '../../models/useHarnessSetup.ts';

export function harnessChoice({ pending, installErrors, rows }: Pick<HarnessSetup, 'pending' | 'installErrors' | 'rows'>,
  availability: Record<Exclude<Harness, 'pi'>, Availability | undefined>) {
  const installationBlock = (id: Harness) => {
    if (pending?.includes(id)) return installationLabels.installing;
    if (installErrors?.[id]) return installationLabels.failed;
    const row = rows?.find(row => row.id === id);
    return row && !harnessUsable(row) ? installationLabels[row.state] : undefined;
  };
  const options = candidateHarnesses.map(id => ({
    id, label: harnessFacts[id].pickerName,
    blocked: installationBlock(id) ?? (id === 'pi' || availability[id] === 'available' ? undefined : '不可用'),
  }));
  return { options, startHarness: options.find(option => !option.blocked)?.id };
}
