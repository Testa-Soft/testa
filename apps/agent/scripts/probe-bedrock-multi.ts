/**
 * Diagnose Bedrock model access — try several model + region combos to
 * see exactly where the propagation has reached.
 *
 * Run: npx tsx scripts/probe-bedrock-multi.ts
 */

import 'dotenv/config';
import { AnthropicBedrock } from '@anthropic-ai/bedrock-sdk';

interface Combo {
  readonly region: string;
  readonly modelId: string;
  readonly label: string;
}

const COMBOS: readonly Combo[] = [
  {
    region: 'eu-central-1',
    modelId: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    label: 'Sonnet 4.5 (eu-central-1)',
  },
  {
    region: 'eu-west-1',
    modelId: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    label: 'Sonnet 4.5 (eu-west-1)',
  },
  {
    region: 'eu-west-3',
    modelId: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    label: 'Sonnet 4.5 (eu-west-3)',
  },
  {
    region: 'eu-north-1',
    modelId: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    label: 'Sonnet 4.5 (eu-north-1)',
  },
  {
    region: 'eu-central-1',
    modelId: 'eu.anthropic.claude-haiku-4-5-20251001-v1:0',
    label: 'Haiku 4.5 (eu-central-1)',
  },
  {
    region: 'eu-central-1',
    modelId: 'eu.anthropic.claude-3-5-sonnet-20241022-v2:0',
    label: 'Sonnet 3.5 v2 (eu-central-1)',
  },
];

async function probe(c: Combo): Promise<{ ok: boolean; ms: number; err?: string }> {
  const client = new AnthropicBedrock({ awsRegion: c.region });
  const start = Date.now();
  try {
    await client.messages.create({
      model: c.modelId,
      max_tokens: 16,
      messages: [{ role: 'user', content: 'OK' }],
    });
    return { ok: true, ms: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      ms: Date.now() - start,
      err: err instanceof Error ? err.message.slice(0, 140) : String(err),
    };
  }
}

(async () => {
  console.log(`AWS key prefix=${process.env['AWS_ACCESS_KEY_ID']?.slice(0, 6)}…\n`);
  for (const c of COMBOS) {
    const r = await probe(c);
    const status = r.ok ? '✓ OK' : '✗ FAIL';
    console.log(`${status} ${c.label}: ${r.ms}ms`);
    if (!r.ok) console.log(`     → ${r.err}`);
  }
})();
