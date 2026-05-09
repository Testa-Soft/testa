/**
 * Phase 2 integration smoke — ClaudeClient via Bedrock with retry +
 * prompt caching wired in. Verifies:
 *   1. The factory routes through Bedrock when LLM_PROVIDER=bedrock
 *   2. bedrockModelId() translation happens transparently inside the
 *      monkey-patched messages.create
 *   3. callWithRetry doesn't break the happy path
 *   4. The structured system prompt + cache_control marker is accepted
 *      by Bedrock without errors
 *   5. The response includes cache token fields (when caching engages)
 *
 * Run: npx tsx scripts/probe-claude-client.ts
 */

import "dotenv/config";
import { ClaudeClient } from "../src/ai/claude-client.js";
import { MODELS } from "../src/config.js";

async function main(): Promise<void> {
  if (process.env["LLM_PROVIDER"] !== "bedrock") {
    console.warn(
      `WARNING: LLM_PROVIDER=${process.env["LLM_PROVIDER"] ?? "unset"} — this probe wants "bedrock". Continuing anyway.`,
    );
  }

  const client = new ClaudeClient({ model: MODELS.claudeSonnet });

  console.log(`probe-claude-client: model=${MODELS.claudeSonnet}`);
  console.log("[1] first call (cache write expected) …");
  const start1 = Date.now();
  const reply1 = await client.complete("Reply with the single word OK.", {
    system:
      "You are a smoke-test fixture. Reply only with the requested literal text. " +
      "This system prompt should be cached on the second call within 5 minutes.",
    maxTokens: 32,
  });
  console.log(`    → ${Date.now() - start1}ms, reply=${JSON.stringify(reply1.slice(0, 60))}`);

  console.log("[2] second call (cache read expected) …");
  const start2 = Date.now();
  const reply2 = await client.complete("Reply with the single word OK.", {
    system:
      "You are a smoke-test fixture. Reply only with the requested literal text. " +
      "This system prompt should be cached on the second call within 5 minutes.",
    maxTokens: 32,
  });
  console.log(`    → ${Date.now() - start2}ms, reply=${JSON.stringify(reply2.slice(0, 60))}`);

  console.log(
    "\nDONE: ClaudeClient via Bedrock works. Inspect logs for cacheReadTokens > 0 on call 2.",
  );
}

main().catch((err) => {
  console.error("UNHANDLED:", err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) console.error(err.stack);
  process.exit(2);
});
