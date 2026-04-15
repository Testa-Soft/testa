import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "./tool-types.js";
import { ToolError } from "../core/errors.js";

/**
 * Wraps an MCP server tool as a unified Tool.
 * Takes an MCP client and a tool name discovered from the server.
 */
class McpTool implements Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: z.ZodType;
  private readonly mcpInputSchema: Record<string, unknown>;

  constructor(
    private readonly client: Client,
    private readonly mcpToolName: string,
    mcpDescription: string,
    mcpInputSchema: Record<string, unknown>,
  ) {
    this.name = mcpToolName;
    this.description = mcpDescription;
    // MCP tools provide JSON Schema — use z.any() for runtime, rely on MCP server for validation
    this.inputSchema = z.record(z.string(), z.unknown());
    this.mcpInputSchema = mcpInputSchema;
  }

  async execute(input: unknown): Promise<unknown> {
    try {
      const result = await this.client.callTool({
        name: this.mcpToolName,
        arguments: input as Record<string, unknown>,
      });

      if (result.isError) {
        throw new ToolError(
          this.name,
          `MCP tool returned error: ${JSON.stringify(result.content)}`,
        );
      }

      return result.content;
    } catch (err) {
      if (err instanceof ToolError) throw err;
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
      input_schema: this.mcpInputSchema as Anthropic.Messages.Tool.InputSchema,
    };
  }
}

/**
 * Discover tools from an MCP server and create Tool adapters.
 */
export async function createMcpTools(client: Client): Promise<Tool[]> {
  const { tools: mcpTools } = await client.listTools();

  return mcpTools.map(
    (t) =>
      new McpTool(
        client,
        t.name,
        t.description ?? "",
        (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
      ),
  );
}
