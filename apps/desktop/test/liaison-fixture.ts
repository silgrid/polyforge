// carries: apps/desktop/test/liaison-models.spec.ts
import type { Page } from '@playwright/test';
import type { AgentChange, AgentModel, AgentsReply } from '@polyforge/contract';

export async function liaisonAgent(page: Page, models?: AgentModel[]) {
  const sent: AgentChange[] = [], held = { models };
  await page.route('**/api/settings/agents', async route => {
    const input = route.request().method() === 'POST' ? route.request().postDataJSON() as AgentChange : undefined;
    if (input?.action === 'change' && input.id === 'liaison' && 'picks' in input.change) {
      sent.push(input);
      held.models = input.change.picks.models;
      const reply = await (await page.request.get('/api/settings/agents')).json() as AgentsReply;
      return route.fulfill({ json: { ...reply, liaison: { models: held.models } } });
    }
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json() as AgentsReply, liaison: { models: held.models } } });
  });
  return sent;
}
