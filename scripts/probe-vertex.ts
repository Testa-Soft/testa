/**
 * Phase 0 smoke test for Vertex AI Express Mode (API-key auth).
 *
 * Probes whether `GEMINI_VERTEX_API_KEY` (an `AQ.…` Vertex Express API key)
 * routes correctly through `@google/genai`'s `{ apiKey, vertexai: true }`
 * shape, and whether `gemini-3.1-flash-image-preview` (Nano Banana 3.1)
 * is reachable via that auth path.
 *
 * Run: npx tsx scripts/probe-vertex.ts
 */

import "dotenv/config";
import { GoogleGenAI } from "@google/genai";

// 1x1 transparent PNG, base64.
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function probeTextModel(client: GoogleGenAI): Promise<void> {
  console.log("[1/2] auth check: gemini-2.5-flash text-only call");
  const start = Date.now();
  const resp = await client.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [
      { role: "user", parts: [{ text: "Reply with the single word OK." }] },
    ],
  });
  const text = resp.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("");
  console.log(`      → ${Date.now() - start}ms, response="${text?.slice(0, 60)}"`);
}

async function probeImageModel(client: GoogleGenAI): Promise<void> {
  console.log("[2/2] target model: gemini-3.1-flash-image-preview");
  const start = Date.now();
  const resp = await client.models.generateContent({
    model: "gemini-3.1-flash-image-preview",
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { data: TINY_PNG_B64, mimeType: "image/png" } },
          { text: "Generate a slightly different version of this image." },
        ],
      },
    ],
    config: { imageConfig: { imageSize: "1K" } },
  });

  const parts = resp.candidates?.[0]?.content?.parts ?? [];
  const hasImage = parts.some((p) => Boolean(p.inlineData?.data));
  console.log(
    `      → ${Date.now() - start}ms, parts=${parts.length}, hasImage=${hasImage}`,
  );
}

async function main(): Promise<void> {
  const apiKey = process.env["GEMINI_VERTEX_API_KEY"];
  if (!apiKey) {
    console.error("FAIL: GEMINI_VERTEX_API_KEY not set in .env");
    process.exit(1);
  }
  console.log(
    `probe-vertex: apiKey prefix=${apiKey.slice(0, 6)}…, length=${apiKey.length}`,
  );

  const client = new GoogleGenAI({ apiKey, vertexai: true });

  try {
    await probeTextModel(client);
  } catch (err) {
    console.error("[1/2] FAILED:", err instanceof Error ? err.message : err);
  }

  try {
    await probeImageModel(client);
  } catch (err) {
    console.error("[2/2] FAILED:", err instanceof Error ? err.message : err);
    process.exit(2);
  }

  console.log("\nDONE: Vertex Express API key is functional.");
}

main().catch((err) => {
  console.error("UNHANDLED:", err);
  process.exit(3);
});
