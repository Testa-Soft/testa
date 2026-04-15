/**
 * Test-only Anthropic client stub, shared by the classification tests.
 *
 * The classify pipeline makes one `messages.create` call per page with
 * `tool_choice: { type: "tool", name: "classify_page" }`. Production code
 * treats the SDK return value as opaque — it only reads `content` and
 * looks for a `tool_use` block. So the minimum fake shape is:
 *
 *   { content: [{ type: "tool_use", name: "classify_page", input: ... }] }
 *
 * The helper below lets individual tests script the responses sequence,
 * inject a rejection, or count call invocations.
 */
import { vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

export interface FakeAnthropicContent {
  readonly content: ReadonlyArray<
    | { readonly type: "tool_use"; readonly name: string; readonly input: unknown }
    | { readonly type: "text"; readonly text: string }
  >;
}

export type FakeCreateImpl = (
  ...args: unknown[]
) => Promise<FakeAnthropicContent> | FakeAnthropicContent;

export interface FakeAnthropic {
  readonly client: Anthropic;
  readonly create: ReturnType<typeof vi.fn>;
}

/**
 * Build a minimal `Anthropic`-typed stub that delegates every call to
 * the supplied implementation. Use the returned `create` spy to assert
 * on call counts / arguments.
 */
export function makeFakeAnthropic(impl: FakeCreateImpl): FakeAnthropic {
  const create = vi.fn(impl);
  const client = {
    messages: { create },
  } as unknown as Anthropic;
  return { client, create };
}

/**
 * Convenience: build a `tool_use` content block with the given tool
 * name + structured input. Pass the result to `makeFakeAnthropic` as
 * the return value of the `create` implementation.
 */
export function toolUseBlock(
  name: string,
  input: unknown,
): FakeAnthropicContent {
  return { content: [{ type: "tool_use", name, input }] };
}

/**
 * Convenience: build a `text`-only response (no tool block). Used to
 * test the `no-tool-block` silent-failure path.
 */
export function textOnlyBlock(text: string): FakeAnthropicContent {
  return { content: [{ type: "text", text }] };
}

/**
 * Build a fake Anthropic that returns a canned sequence of responses,
 * one per `create` call, in order. Throws if the script runs out —
 * makes missing-expected-call bugs fail loudly instead of returning
 * `undefined`.
 */
export function scriptedAnthropic(
  responses: ReadonlyArray<FakeAnthropicContent>,
): FakeAnthropic {
  let i = 0;
  return makeFakeAnthropic(() => {
    if (i >= responses.length) {
      throw new Error(
        `scriptedAnthropic: exhausted — requested call ${i + 1} but only ${responses.length} responses scripted`,
      );
    }
    const r = responses[i]!;
    i++;
    return r;
  });
}

/**
 * Build a fake Anthropic that throws a specific error on every call.
 * Use for testing the `caught-error` silent-failure path in classify-page.
 * The thrown object is shaped like a real Anthropic SDK error so the
 * harness can read `.status` if needed.
 */
export function erroringAnthropic(
  error: { readonly status?: number; readonly message: string; readonly name?: string },
): FakeAnthropic {
  return makeFakeAnthropic(() => {
    const err = new Error(error.message) as Error & { status?: number };
    if (error.status !== undefined) err.status = error.status;
    if (error.name !== undefined) err.name = error.name;
    throw err;
  });
}
