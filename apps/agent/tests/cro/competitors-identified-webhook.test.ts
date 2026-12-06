/**
 * The `competitors-identified` webhook is fired mid-analysis, the moment
 * the competitive-research agent settles — ahead of analysis-complete and
 * long before any roadmap exists. crobot turns it into a Klaviyo event
 * naming the lead's competitors.
 *
 * These tests pin the two things a downstream consumer depends on: the
 * exact payload projection ({name, website}) and the "never break the
 * pipeline" failure policy for malformed LLM output.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditOrchestrator } from '../../src/cro/orchestrator.js';

const IDS = { auditId: 'audit-1', analysisId: 'analysis-1', runId: 'run-1' };

interface TestOrchestrator {
  logger: { info: (m: string) => void; warning: (m: string) => void; error: (m: string) => void };
  fireCompetitorsIdentifiedWebhook: (
    url: string,
    secret: string | undefined,
    ids: typeof IDS,
    competitive: unknown,
  ) => Promise<void>;
}

function makeOrchestrator(): TestOrchestrator {
  // Bypass the constructor — the webhook path touches only `logger` and
  // the private fireAuditWebhook (which uses global fetch).
  const orchestrator = Object.create(AuditOrchestrator.prototype) as TestOrchestrator;
  orchestrator.logger = { info: () => {}, warning: () => {}, error: () => {} };

  return orchestrator;
}

function competitiveResult(
  competitors: ReadonlyArray<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    competitivePositioning: {
      description: "Benchmarked against the vertical's leaders.",
      insight: 'Undercut on onboarding friction.',
      competitors: competitors.map((c) => ({
        id: 'c-default',
        name: 'Default Co',
        website: 'https://default.example.com',
        philosophy: 'p',
        freeTier: 'f',
        entryPaidPrice: '$1',
        valueMetric: 'seat',
        enterpriseApproach: 'e',
        keyStrength: 's',
        keyVulnerability: 'v',
        scores: { usability: 5, clarity: 5, friction: 5, trust: 5, style: 5 },
        ...c,
      })),
    },
  };
}

/** Body of the single fetch call made, parsed. */
function sentBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  return JSON.parse(fetchMock.mock.calls[0]![1].body);
}

describe('competitors-identified webhook', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 202, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('projects competitors down to name + website', async () => {
    await makeOrchestrator().fireCompetitorsIdentifiedWebhook(
      'https://crobot.test/api/webhooks/cro_audit/competitors-identified',
      's3cret',
      IDS,
      competitiveResult([
        { id: 'c1', name: 'Competitor A', website: 'https://competitor-a.com' },
        { id: 'c2', name: 'Competitor B', website: 'https://competitor-b.com' },
      ]),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = sentBody(fetchMock);

    expect(body.event).toBe('audit.competitors.identified');
    expect(body.runId).toBe('run-1');
    expect(body.count).toBe(2);
    expect(body.competitors).toEqual([
      { id: 'c1', name: 'Competitor A', website: 'https://competitor-a.com' },
      { id: 'c2', name: 'Competitor B', website: 'https://competitor-b.com' },
    ]);
  });

  it('signs the request with the shared webhook secret', async () => {
    await makeOrchestrator().fireCompetitorsIdentifiedWebhook(
      'https://crobot.test/hook',
      's3cret',
      IDS,
      competitiveResult([{ name: 'Competitor A' }]),
    );

    expect(fetchMock.mock.calls[0]![1].headers['X-Webhook-Secret']).toBe('s3cret');
  });

  it('sends website: null when the model could not resolve a URL', async () => {
    await makeOrchestrator().fireCompetitorsIdentifiedWebhook(
      'https://crobot.test/hook',
      undefined,
      IDS,
      competitiveResult([{ name: 'Competitor A', website: '   ' }]),
    );

    // Nulled, not dropped — the name alone is still segmentable.
    expect(sentBody(fetchMock).competitors).toEqual([
      { id: 'c-default', name: 'Competitor A', website: null },
    ]);
  });

  it('skips the webhook when no competitor has a usable name', async () => {
    await makeOrchestrator().fireCompetitorsIdentifiedWebhook(
      'https://crobot.test/hook',
      undefined,
      IDS,
      competitiveResult([{ name: '  ' }]),
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('skips the webhook when the competitive block is malformed', async () => {
    // LLM output crossing a service boundary: a broken payload must
    // produce no webhook rather than a corrupt one.
    for (const malformed of [null, {}, { competitivePositioning: { competitors: 'nope' } }]) {
      await makeOrchestrator().fireCompetitorsIdentifiedWebhook(
        'https://crobot.test/hook',
        undefined,
        IDS,
        malformed,
      );
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('swallows delivery failures — marketing must not break the audit', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'));

    await expect(
      makeOrchestrator().fireCompetitorsIdentifiedWebhook(
        'https://crobot.test/hook',
        undefined,
        IDS,
        competitiveResult([{ name: 'Competitor A' }]),
      ),
    ).resolves.toBeUndefined();
  });
});
