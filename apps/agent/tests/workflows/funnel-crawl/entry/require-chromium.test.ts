import { describe, expect, it } from 'vitest';
import { requireChromium } from './fixture-site.js';

describe('requireChromium', () => {
  it('fails under CI when Chromium cannot launch', async () => {
    await expect(requireChromium(async () => false, { CI: 'true' })).rejects.toThrow(/Chromium/);
  });
  it('reports unavailable (so tests skip) outside CI', async () => {
    await expect(requireChromium(async () => false, {})).resolves.toBe(false);
  });
  it('reports available when it launches, in or out of CI', async () => {
    await expect(requireChromium(async () => true, { CI: '1' })).resolves.toBe(true);
    await expect(requireChromium(async () => true, {})).resolves.toBe(true);
  });
});
