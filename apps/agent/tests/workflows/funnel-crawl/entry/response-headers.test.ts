import { describe, expect, it } from 'vitest';
import { sanitizedResponseHeaders } from '../../../../src/workflows/funnel-crawl/entry/response-headers.js';

describe('sanitizedResponseHeaders', () => {
  it('drops Set-Cookie and Speculation-Rules, any case', () => {
    expect(
      sanitizedResponseHeaders({
        'Set-Cookie': 'a=1',
        'speculation-rules': '"/r.json"',
        'content-type': 'text/html',
      }),
    ).toEqual({ 'content-type': 'text/html' });
  });

  it('drops hint entries from Link and keeps the rest', () => {
    const out = sanitizedResponseHeaders({
      link: '</a>; rel=prefetch, </b>; rel="prerender", </c>; rel=preload; as=fetch, </d>; rel=modulepreload, </e.css>; rel=stylesheet, <https://x/>; rel="canonical"',
    });
    expect(out['link']).toBe('</e.css>; rel=stylesheet, <https://x/>; rel="canonical"');
  });

  it('drops the Link header when every entry is a hint', () => {
    expect(sanitizedResponseHeaders({ Link: '</a>; rel=preload; as=style' })).toEqual({});
  });

  it('treats a multi-token rel as a hint if any token is', () => {
    expect(sanitizedResponseHeaders({ link: '</a>; rel="next prefetch"' })).toEqual({});
  });
});
