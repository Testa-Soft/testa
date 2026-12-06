import type Anthropic from '@anthropic-ai/sdk';
import { ToolError } from '../core/errors.js';
import type { Tool } from './tool-types.js';

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): this {
    if (this.tools.has(tool.name)) {
      throw new ToolError(tool.name, `Tool "${tool.name}" already registered`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }

  registerAll(tools: readonly Tool[]): this {
    for (const tool of tools) {
      this.register(tool);
    }
    return this;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  async execute(name: string, input: unknown): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ToolError(name, `Tool "${name}" not found in registry`);
    }
    return tool.execute(input);
  }

  /** Convert all registered tools to Claude API tool format */
  toClaudeFormat(): Anthropic.Messages.Tool[] {
    return [...this.tools.values()].map((t) => t.toClaudeFormat());
  }

  /** List all tool names */
  list(): string[] {
    return [...this.tools.keys()];
  }

  get size(): number {
    return this.tools.size;
  }
}
