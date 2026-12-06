import { describe, expect, it, vi } from 'vitest';
import {
  AGENT_HEADER_NAME,
  AGENT_UA_SUFFIX,
  installRouteGuard,
  withAgentUserAgent,
} from '../../../../src/workflows/funnel-crawl/entry/agent-identity.js';

type Handler = (route: unknown) => Promise<void>;

function fakeRoute(url: string, method = 'GET') {
  return {
    request: () => ({
      url: () => url,
      method: () => method,
      allHeaders: async () => ({ accept: '*/*', cookie: 'a=1' }),
    }),
    abort: vi.fn().mockResolvedValue(undefined),
    continue: vi.fn().mockResolvedValue(undefined),
  };
}

async function install(options: { identify: boolean; getOnly: boolean }) {
  let handler: Handler | undefined;
  const context = {
    route: vi.fn(async (_pattern: string, h: Handler) => {
      handler = h;
    }),
  };
  await installRouteGuard(context as never, { ...options, siteUrl: 'https://www.example.com/' });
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

describe('installRouteGuard', () => {
  it('adds X-Testa-Agent to same-site requests only', async () => {
    const { run } = await install({ identify: true, getOnly: false });
    const same = fakeRoute('https://app.example.com/x.js');
    await run(same);
    expect(same.continue).toHaveBeenCalledWith({
      headers: { accept: '*/*', cookie: 'a=1', [AGENT_HEADER_NAME]: '1' },
    });
    const third = fakeRoute('https://cdn.other.com/x.js');
    await run(third);
    expect(third.continue).toHaveBeenCalledWith({ headers: { accept: '*/*', cookie: 'a=1' } });
  });

  it('aborts non-GET requests when getOnly', async () => {
    const { run } = await install({ identify: true, getOnly: true });
    const post = fakeRoute('https://www.example.com/submit', 'POST');
    await run(post);
    expect(post.abort).toHaveBeenCalled();
    expect(post.continue).not.toHaveBeenCalled();
    const get = fakeRoute('https://www.example.com/', 'GET');
    await run(get);
    expect(get.abort).not.toHaveBeenCalled();
  });

  it('strips the Cookie header when stripCookies is set', async () => {
    let handler: Handler | undefined;
    const context = {
      route: vi.fn(async (_p: string, h: Handler) => {
        handler = h;
      }),
    };
    await installRouteGuard(context as never, {
      identify: true,
      getOnly: true,
      stripCookies: true,
      siteUrl: 'https://www.example.com/',
    });
    const r = fakeRoute('https://www.example.com/a.png');
    await handler?.(r);
    expect(r.continue).toHaveBeenCalledWith({
      headers: { accept: '*/*', [AGENT_HEADER_NAME]: '1' },
    });
  });

  it('installs nothing when both features are off', async () => {
    const { context } = await install({ identify: false, getOnly: false });
    expect(context.route).not.toHaveBeenCalled();
  });
});
