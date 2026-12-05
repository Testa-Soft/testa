import type { z } from "zod";
import type { WorkflowStep, AgentContext } from "../core/types.js";
import type { ClaudeClient } from "./claude-client.js";
import type { ToolRegistry } from "../tools/tool-registry.js";
import { renderPrompt } from "./prompt-template.js";
import { extractJson } from "./claude-client.js";
import { AiError } from "../core/errors.js";

export interface AgentLoopStepDefinition<TInput, TOutput> {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly dependencies?: readonly string[];
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly continueOnFailure?: boolean;
  readonly retries?: number;

  /** System prompt -- mission and rules for this agent. */
  readonly systemPrompt: string;

  /** Prompt template with {{variable}} placeholders. */
  readonly promptTemplate: string;

  /** Transform step input into template variables. */
  readonly buildVariables?: (
    input: TInput,
    context: AgentContext,
  ) => Record<string, string>;

  /**
   * Factory that creates a scoped ToolRegistry for this execution.
   * Called once per execute() invocation. The factory receives the
   * step input and context so it can create tools that close over
   * runtime resources (e.g., a Playwright Page).
   */
  readonly createTools: (
    input: TInput,
    context: AgentContext,
  ) => ToolRegistry | Promise<ToolRegistry>;

  /**
   * Optional cleanup callback -- runs in a finally block after the
   * agent loop completes (success or failure). Use for resource
   * cleanup (close browser, etc.).
   */
  readonly cleanup?: () => Promise<void>;

  /**
   * Optional output builder. When provided, the agent loop ignores
   * Claude's final text and calls this function instead. Use when
   * the real output is accumulated in tool-side state (e.g., a
   * CrawlSession that collects pages as tools run).
   *
   * The function receives the step input and context so it can
   * access any shared runtime state via closures.
   */
  readonly buildOutput?: (
    input: TInput,
    context: AgentContext,
  ) => TOutput | Promise<TOutput>;

  /** Additional completion options (maxTokens, temperature, maxRounds). */
  readonly completionOptions?: {
    readonly maxTokens?: number;
    readonly temperature?: number;
    readonly maxRounds?: number;
  };
}

/**
 * Factory: creates a WorkflowStep that runs a multi-turn Claude conversation
 * with tools. The agent loop continues until Claude stops calling tools and
 * returns a final text response, which is parsed as structured JSON output.
 *
 * This is the multi-turn equivalent of createAiStep().
 */
export function createAgentLoopStep<TInput, TOutput>(
  claude: ClaudeClient,
  def: AgentLoopStepDefinition<TInput, TOutput>,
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
      const tools = await def.createTools(input, context);
      const cleanupFn = def.cleanup;

      try {
        const variables = def.buildVariables
          ? def.buildVariables(input, context)
          : { input: JSON.stringify(input, null, 2) };

        const prompt = renderPrompt(def.promptTemplate, variables);

        const response = await claude.complete(prompt, {
          system: def.systemPrompt,
          tools,
          maxTokens: def.completionOptions?.maxTokens,
          temperature: def.completionOptions?.temperature,
          maxRounds: def.completionOptions?.maxRounds,
        });

        // When buildOutput is provided, the real output comes from
        // tool-side state (e.g. CrawlSession), not Claude's text.
        if (def.buildOutput) {
          return await def.buildOutput(input, context);
        }

        // Otherwise parse the final text response as structured output.
        const jsonStr = extractJson(response);
        if (!jsonStr) {
          throw new AiError(
            `Agent loop ended without JSON output. Last response: ${response.slice(0, 200)}`,
          );
        }

        const parsed = JSON.parse(jsonStr) as unknown;
        const result = def.outputSchema.safeParse(parsed);
        if (!result.success) {
          throw new AiError(
            `Agent loop output doesn't match schema: ${result.error.message}`,
          );
        }

        return result.data;
      } finally {
        if (cleanupFn) {
          await cleanupFn().catch((err: unknown) => {
            console.warn(
              `[agent-loop:${def.id}] cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }
      }
    },
  };
}
