import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalAgentAddress } from '@polyforge/contract';
import { addressBook, stepDuty, type AddressBookEntry } from '@polyforge/messaging';
import type { Guard } from './guard/index.ts';

/** The ticket's address book: every member step and the ticket butler, with duties from step brief headings. */
export function ticketAddressBook(guard: Pick<Guard, 'list' | 'members'>, root: string, wi: string): string {
  const members = guard.members(wi);
  const run = guard.list().find(row => row.wi === wi);
  const steps = (run?.lane as { header?: { steps?: readonly { id: string; brief?: string }[] } } | undefined)?.header?.steps ?? [];
  const ordered = [...steps.map(step => step.id).filter(id => id in members.agents),
    ...Object.keys(members.agents).filter(id => !steps.some(step => step.id === id))];
  const entries: AddressBookEntry[] = [];
  for (const step of ordered) {
    const id = members.agents[step];
    if (!id) continue;
    let duty = step;
    const brief = steps.find(row => row.id === step)?.brief;
    if (brief) {
      try { duty = stepDuty(readFileSync(join(root, wi, 'lane', brief), 'utf8'), step); }
      catch { duty = step; }
    }
    try { entries.push({ member: step, address: canonicalAgentAddress(id), duty }); } catch { /* skip invalid id */ }
  }
  if (members.butler) {
    try { entries.push({ member: 'butler', address: canonicalAgentAddress(members.butler), duty: '票管家' }); } catch { /* skip invalid id */ }
  }
  return addressBook(entries);
}

/** The ticket butler's opening preface: handbooks, bound CLI context and the current address book. */
export function ticketPreface(input: {
  handbooks: string; context?: string; ticket: boolean; guard: Pick<Guard, 'list' | 'members'>; root: string; wi?: string;
}): string {
  const book = input.ticket && input.wi !== undefined ? ticketAddressBook(input.guard, input.root, input.wi) : '';
  return [input.handbooks, input.context, book].filter((text): text is string => typeof text === 'string' && text.length > 0).join('\n\n');
}
