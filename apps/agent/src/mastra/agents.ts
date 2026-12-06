/**
 * Mastra agents. Instructions are a FUNCTION over the prompt registry, so a
 * console edit (DB override -> `refreshPromptCache`) is picked up on the very
 * next run of the same Agent instance, with no restart.
 */

import { Agent } from '@mastra/core/agent';
import { getPrompt } from '../cro/console/prompt-registry.js';
import type { TestaLanguageModel } from './models.js';

export const OBSERVATION_PROMPT_NAME = 'observation.system';

/** Text agent whose system prompt is the console-tunable `observation.system`. */
export function createObservationAgent(model: TestaLanguageModel, id = 'observationAgent'): Agent {
  return new Agent({
    id,
    name: id,
    instructions: () => getPrompt(OBSERVATION_PROMPT_NAME),
    model,
  });
}
