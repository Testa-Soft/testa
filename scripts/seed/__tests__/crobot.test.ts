import { describe, expect, test } from 'bun:test';
import {
  encodeManifest,
  manifestFor,
  parseSeedResults,
  refreshCommand,
  trafficShares,
  upsertCommand,
} from '../src/crobot.ts';
import { assertNotProduction } from '../src/sink.ts';

const EXP = {
  key: 'checkout-badges',
  name: 'Checkout badges',
  start: '2026-11-10',
  goals: [{ type: 'purchase', rank: 'primary' }],
  variations: [
    { identifier: 0, visitors: 1000 },
    { identifier: 1, name: 'Badges', visitors: 1000 },
    { identifier: 2, visitors: 1000 },
  ],
};

describe('trafficShares', () => {
  test('sums to 100 with largest remainders', () => {
    expect(trafficShares([1, 1, 1])).toEqual([34, 33, 33]);
    expect(trafficShares([600, 400])).toEqual([60, 40]);
    expect(trafficShares([0, 0])).toEqual([0, 0]);
  });
});

describe('manifestFor', () => {
  test('builds the crobot manifest from a staging experiment', () => {
    const m = manifestFor(EXP, 'experiments[0]');
    expect(m).toEqual({
      key: 'checkout-badges',
      title: 'Checkout badges',
      start: '2026-11-10',
      variations: [
        { identifier: 0, traffic: 34 },
        { identifier: 1, name: 'Badges', traffic: 33 },
        { identifier: 2, traffic: 33 },
      ],
      goals: [{ type: 'purchase', rank: 'primary' }],
    });
  });

  test('rejects a missing or malformed key', () => {
    expect(() => manifestFor({ ...EXP, key: 'Bad Key' }, 'e')).toThrow(/key/);
    expect(() => manifestFor({ ...EXP, key: undefined }, 'e')).toThrow(/key/);
  });

  test('upsert command carries the manifest as base64 JSON', () => {
    const m = manifestFor(EXP, 'e');
    const cmd = upsertCommand(1, m);
    expect(cmd.startsWith('php artisan testa:seed-experiment upsert --project=1 --manifest=')).toBe(
      true,
    );
    const b64 = cmd.split('--manifest=')[1] ?? '';
    expect(JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))).toEqual(m);
    expect(b64).toBe(encodeManifest(m));
    expect(refreshCommand(42)).toContain('refresh --experiment=42');
  });
});

describe('parseSeedResults', () => {
  test('reads SEED_RESULT lines out of command output', () => {
    const out = [
      'Xdebug: noise',
      'SEED_RESULT {"action":"upsert","ok":true,"key":"a","project_id":1,"experiment_id":15,"identifier":15}',
      'other line',
      ' SEED_RESULT {"action":"upsert","ok":false,"error":"boom"}',
    ].join('\n');
    const results = parseSeedResults(out);
    expect(results).toHaveLength(2);
    expect(results[0]?.identifier).toBe(15);
    expect(results[1]?.ok).toBe(false);
  });
});

describe('assertNotProduction', () => {
  test('refuses the live collectors only', () => {
    expect(() => assertNotProduction('https://config.testa-soft.tech')).toThrow(/production/);
    expect(() => assertNotProduction('https://testa-collector.fly.dev/')).toThrow(/production/);
    expect(() => assertNotProduction('https://testa-collector-staging.fly.dev')).not.toThrow();
  });
});
