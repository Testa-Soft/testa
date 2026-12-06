import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_HEADER_NAME,
  AGENT_UA_SUFFIX,
  installRouteGuard,
  withAgentUserAgent,
} from '../../../../src/workflows/funnel-crawl/entry/agent-identity.js';

type Handler = (route: unknown) => Promise<void>;

function fakeRoute(url: string) {
  return {
    request: () => ({
      url: () => url,
      allHeaders: async () => ({ accept: '*/*', cookie: 'a=1' }),
    }),
    abort: vi.fn().mockResolvedValue(undefined),
    continue: vi.fn().mockResolvedValue(undefined),
  };
}

async function install() {
  let handler: Handler | undefined;
  const context = {
    route: vi.fn(async (_pattern: string, h: Handler) => {
      handler = h;
    }),
  };
  await installRouteGuard(context as never, { siteUrl: 'https://www.example.com/' });
  return { context, run: (r: unknown) => handler?.(r) };
}

describe('withAgentUserAgent', () => {
  it('appends the suffix once', () => {
    const ua = withAgentUserAgent('Mozilla/5.0 Chrome/1');
    expect(ua).toBe(`Mozilla/5.0 Chrome/1 ${AGENT_UA_SUFFIX}`);
    expect(withAgentUserAgent(ua)).toBe(ua);
    expect(AGENT_UA_SUFFIX).toBe('TestaAgent/1.0');
  });
});

describe('installRouteGuard (identity only)', () => {
  it('adds X-Testa-Agent to same-site requests only', async () => {
    const { run } = await install();
    const same = fakeRoute('https://app.example.com/x.js');
    await run(same);
    expect(same.continue).toHaveBeenCalledWith({
      headers: { accept: '*/*', cookie: 'a=1', [AGENT_HEADER_NAME]: '1' },
    });
    const third = fakeRoute('https://cdn.other.com/x.js');
    await run(third);
    expect(third.continue).toHaveBeenCalledWith();
  });
});
