/**
 * Verifies the prompt registry — catalog, override-vs-canonical, and the
 * test-only setter that lets us assert override behavior without a DB.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  _setOverrideForTest,
  getCanonicalPrompt,
  getPrompt,
  getPromptDefinition,
  hasOverride,
  listPromptDefinitions,
} from '../../../src/cro/console/prompt-registry.js';

describe('prompt registry', () => {
  afterEach(() => {
    // Reset every override the catalog knows about so tests stay isolated.
    for (const def of listPromptDefinitions()) {
      _setOverrideForTest(def.name, null);
    }
  });

  it('catalog covers every pipeline-stage prompt colleagues need to tune', () => {
    const names = listPromptDefinitions().map((p) => p.name);
    // These are the ones the operator console UI surfaces.
    expect(names).toEqual(
      expect.arrayContaining([
        'observation.system',
        'synthesis.system',
        'insights.system',
        'roadmap.system',
        'crawler.system',
      ]),
    );
  });

  it('getPrompt returns canonical when no override is set', () => {
    const def = getPromptDefinition('insights.system')!;
    expect(getPrompt('insights.system')).toBe(def.canonical);
    expect(hasOverride('insights.system')).toBe(false);
  });

  it('getPrompt returns the override once it is set', () => {
    _setOverrideForTest('insights.system', 'OVERRIDDEN VOICE');
    expect(getPrompt('insights.system')).toBe('OVERRIDDEN VOICE');
    expect(hasOverride('insights.system')).toBe(true);
  });

  it('getCanonicalPrompt always returns the original even with an override', () => {
    const original = getCanonicalPrompt('insights.system');
    _setOverrideForTest('insights.system', 'DIFFERENT');
    expect(getPrompt('insights.system')).toBe('DIFFERENT');
    expect(getCanonicalPrompt('insights.system')).toBe(original);
  });

  it('clearing an override (null) reverts to canonical', () => {
    const original = getPrompt('insights.system');
    _setOverrideForTest('insights.system', 'edit');
    expect(getPrompt('insights.system')).toBe('edit');
    _setOverrideForTest('insights.system', null);
    expect(getPrompt('insights.system')).toBe(original);
  });

  it('getPrompt for an unknown name returns empty string (no throw)', () => {
    expect(getPrompt('nonsense.system')).toBe('');
  });

  it('crawler.system is non-empty — the funnel-crawl agent prompt resolves at registry load', () => {
    expect(getPrompt('crawler.system').length).toBeGreaterThan(50);
  });
});
