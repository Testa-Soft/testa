import type { z } from 'zod';
import type { AgentContext, WorkflowStep } from '../core/types.js';
import type { ClaudeClient, CompletionOptions } from './claude-client.js';
import { renderPrompt } from './prompt-template.js';

export interface AiStepDefinition<TInput, TOutput> {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly dependencies?: readonly string[];
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly continueOnFailure?: boolean;
  readonly retries?: number;

  /** System prompt for Claude */
  readonly systemPrompt?: string;

  /**
   * Prompt template with {{variable}} placeholders.
   * Receives the step input and context to build template variables.
   */
  readonly promptTemplate: string;

  /**
   * Transform step input into template variables.
   * If not provided, the input is JSON-stringified as {{input}}.
   */
  readonly buildVariables?: (input: TInput, context: AgentContext) => Record<string, string>;

  /** Additional completion options */
  readonly completionOptions?: Omit<CompletionOptions, 'system'>;
}

/**
 * Factory: creates a WorkflowStep that uses Claude AI for execution.
 * The step sends a prompt to Claude and parses the response as structured data.
 */
export function createAiStep<TInput, TOutput>(
  claude: ClaudeClient,
  def: AiStepDefinition<TInput, TOutput>,
): WorkflowStep<TInput, TOutput> {
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    dependencies: def.dependencies ?? [],
    inputSchema: def.inputSchema,
    outputSchema: def.outputSchema,
    continueOnFailure: def.continueOnFailure,
    retries: def.retries,

    async execute(input: TInput, context: AgentContext): Promise<TOutput> {
      const variables = def.buildVariables
        ? def.buildVariables(input, context)
        : { input: JSON.stringify(input, null, 2) };

      const prompt = renderPrompt(def.promptTemplate, variables);

      return claude.completeStructured(prompt, def.outputSchema, {
        system: def.systemPrompt,
        ...def.completionOptions,
      });
    },
  };
}
