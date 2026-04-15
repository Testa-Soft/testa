import type { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";

export interface Tool<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  execute(input: TInput): Promise<TOutput>;
  toClaudeFormat(): Anthropic.Messages.Tool;
}

export interface ToolDefinition<TInput = unknown, TOutput = unknown> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly execute: (input: TInput) => Promise<TOutput>;
}
