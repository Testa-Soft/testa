/** Shared bootstrap for the two "process" scripts of the restart test. */

import type Anthropic from '@anthropic-ai/sdk';
import { createObservationAgent } from '../../../src/mastra/agents.js';
import { createTestaMastra } from '../../../src/mastra/index.js';
import type { TestaLanguageModel } from '../../../src/mastra/models.js';
import { createTrialApprovalWorkflow } from '../../../src/mastra/trial/approval-workflow.js';
import { makeMockModel } from '../helpers.js';

export const OBSERVATION_JSON = JSON.stringify({
  pageUrl: 'x',
  pageTitle: 'x',
  issues: ['slow checkout'],
  opportunities: ['add trust badges'],
  heuristicNotes: { usability: 'u', clarity: 'c', friction: 'f', trust: 't', style: 's' },
  summary: 'A checkout page.',
});

const fakeAnthropic = {
  messages: {
    create: async () => ({
      content: [{ type: 'text', text: OBSERVATION_JSON }],
      usage: { input_tokens: 5, output_tokens: 4 },
      stop_reason: 'end_turn',
    }),
  },
} as unknown as Anthropic;

export function bootMastra() {
  const url = process.env['MASTRA_TRIAL_PG_URL'];
  if (!url) throw new Error('MASTRA_TRIAL_PG_URL is required');
  const { model } = makeMockModel('Checkout is slow.');
  return createTestaMastra({
    connectionString: url,
    schemaName: process.env['MASTRA_TRIAL_SCHEMA'] ?? 'mastra_b1',
    agents: { observationAgent: createObservationAgent(model as unknown as TestaLanguageModel) },
    workflows: { 'trial-approval': createTrialApprovalWorkflow({ anthropic: fakeAnthropic }) },
  });
}
