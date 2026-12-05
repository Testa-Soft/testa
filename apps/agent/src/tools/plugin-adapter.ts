import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import type { Tool, ToolDefinition } from "./tool-types.js";
import { ToolError } from "../core/errors.js";

class PluginTool<TInput, TOutput> implements Tool<TInput, TOutput> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  private readonly executeFn: (input: TInput) => Promise<TOutput>;

  constructor(def: ToolDefinition<TInput, TOutput>) {
    this.name = def.name;
    this.description = def.description;
    this.inputSchema = def.inputSchema;
    this.executeFn = def.execute;
  }

  async execute(input: TInput): Promise<TOutput> {
    const parsed = this.inputSchema.safeParse(input);
    if (!parsed.success) {
      throw new ToolError(
        this.name,
        `Invalid input: ${parsed.error.message}`,
      );
    }
    try {
      return await this.executeFn(parsed.data);
    } catch (err) {
      throw new ToolError(
        this.name,
        err instanceof Error ? err.message : String(err),
        err,
      );
    }
  }

  toClaudeFormat(): Anthropic.Messages.Tool {
    return {
      name: this.name,
      description: this.description,
      input_schema: z.toJSONSchema(this.inputSchema) as Anthropic.Messages.Tool.InputSchema,
    };
  }
}

export function createPluginTool<TInput, TOutput>(
  def: ToolDefinition<TInput, TOutput>,
): Tool<TInput, TOutput> {
  return new PluginTool(def);
}
