/**
 * Phase 0 smoke test for AWS Bedrock — Anthropic Claude Sonnet via Bedrock.
 *
 * Probes whether AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY (eu-central-1)
 * have model access for Sonnet, and that AnthropicBedrock's messages.create
 * shape works against the cross-region inference profile id.
 *
 * Run: npx tsx scripts/probe-bedrock.ts
 */

import "dotenv/config";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";

// Cross-region (EU) inference profile for Sonnet 4.5.
// Use the bare model id only if the inference profile route fails.
const SONNET_INFERENCE_PROFILE = "eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
const SONNET_BARE = "anthropic.claude-sonnet-4-5-20250929-v1:0";

async function probe(modelId: string, label: string): Promise<boolean> {
  const region = process.env["BEDROCK_REGION"] ?? "eu-central-1";
  console.log(`[${label}] modelId=${modelId} region=${region}`);

  const client = new AnthropicBedrock({ awsRegion: region });
  const start = Date.now();
  try {
    const resp = await client.messages.create({
      model: modelId,
      max_tokens: 32,
      messages: [{ role: "user", content: "Reply with the single word OK." }],
    });
    const text = resp.content
      .filter((c): c is Extract<typeof c, { type: "text" }> => c.type === "text")
      .map((c) => c.text)
      .join("");
    console.log(
      `      → ${Date.now() - start}ms, stop=${resp.stop_reason}, text="${text.slice(0, 60)}"`,
    );
    return true;
  } catch (err) {
    console.error(
      `      → FAILED ${Date.now() - start}ms:`,
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

async function main(): Promise<void> {
  if (!process.env["AWS_ACCESS_KEY_ID"] || !process.env["AWS_SECRET_ACCESS_KEY"]) {
    console.error("FAIL: AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY not set");
    process.exit(1);
  }
  console.log(
    `probe-bedrock: AWS key prefix=${process.env["AWS_ACCESS_KEY_ID"]!.slice(0, 6)}…`,
  );

  const okProfile = await probe(SONNET_INFERENCE_PROFILE, "1/2 inference-profile");
  if (okProfile) {
    console.log("\nDONE: Bedrock + cross-region inference profile is functional.");
    process.exit(0);
  }

  console.log("\nFalling back to bare model id (region-local) …");
  const okBare = await probe(SONNET_BARE, "2/2 bare-model");
  if (okBare) {
    console.log(
      "\nDONE: Bedrock works with bare model id only (no cross-region profile access).",
    );
    process.exit(0);
  }

  console.error("\nFAIL: neither inference profile nor bare model worked.");
  process.exit(2);
}

main().catch((err) => {
  console.error("UNHANDLED:", err);
  process.exit(3);
});
