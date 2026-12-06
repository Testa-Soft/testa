/**
 * Unit tests for isRetryableFailure — the classifier that decides whether a
 * failed job gets a backoff retry (transient LLM/capacity) or fails terminally
 * (deterministic).
 */

import { describe, expect, it } from 'vitest';
import { LlmUnavailableError, isRetryableFailure } from '../../src/core/errors.js';

describe('isRetryableFailure', () => {
  it('treats LlmUnavailableError as retryable', () => {
    expect(isRetryableFailure(new LlmUnavailableError('crawl broke', 4))).toBe(true);
  });

  it('treats RetryExhaustedError (by name) as retryable', () => {
    const e = new Error('[claude] gave up after 3 attempts');
    e.name = 'RetryExhaustedError';
    expect(isRetryableFailure(e)).toBe(true);
  });

  it('treats HTTP 429/503/529 status as retryable', () => {
    expect(isRetryableFailure(Object.assign(new Error('x'), { status: 429 }))).toBe(true);
    expect(isRetryableFailure(Object.assign(new Error('x'), { status: 503 }))).toBe(true);
    expect(isRetryableFailure(Object.assign(new Error('x'), { status: 529 }))).toBe(true);
  });

  it('matches transient capacity/timeout message shapes', () => {
    for (const m of [
      '429 rate limit exceeded',
      'Overloaded',
      'service unavailable',
      'request timeout',
      'ETIMEDOUT',
      'ECONNRESET',
      'fetch failed',
      'RESOURCE_EXHAUSTED: quota',
    ]) {
      expect(isRetryableFailure(new Error(m)), m).toBe(true);
    }
  });

  it("does NOT retry an auth-caused crawl failure (bad key won't heal on retry)", () => {
    // The real soclegis.lt case: crawler's Claude calls 401'd, so the crawl
    // threw LlmUnavailableError — but the cause is auth, so fail fast.
    const e = new LlmUnavailableError(
      'Crawl aborted (llm_unavailable): 6 LLM transport failure(s) — last error: 401 {"type":"error","error":{"type":"authentication_error","message":"API key is invalid."}}',
      6,
    );
    expect(isRetryableFailure(e)).toBe(false);
  });

  it('does NOT retry deterministic errors', () => {
    expect(isRetryableFailure(new Error('Invalid startUrl'))).toBe(false);
    expect(isRetryableFailure(new Error('manifest.json not found'))).toBe(false);
    expect(isRetryableFailure(Object.assign(new Error('bad request'), { status: 400 }))).toBe(
      false,
    );
    expect(isRetryableFailure(Object.assign(new Error('unauthorized'), { status: 401 }))).toBe(
      false,
    );
    expect(isRetryableFailure(null)).toBe(false);
    expect(isRetryableFailure(undefined)).toBe(false);
  });

  it('carries the llm error count on LlmUnavailableError', () => {
    const e = new LlmUnavailableError('broke', 7);
    expect(e.llmErrorCount).toBe(7);
    expect(e.name).toBe('LlmUnavailableError');
    expect(e.code).toBe('LLM_UNAVAILABLE');
  });
});
