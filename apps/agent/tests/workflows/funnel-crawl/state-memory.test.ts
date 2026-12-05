import { describe, expect, it } from 'vitest';
import {
  RecentStates,
  computeStateKey,
} from '../../../src/workflows/funnel-crawl/crawler/state-memory.js';

const sig = (o: Partial<Parameters<typeof computeStateKey>[0]> = {}) =>
  computeStateKey({ url: 'https://s.com/', labels: [], overlay: '', formFields: [], ...o });

describe('computeStateKey', () => {
  it('distinguishes a page from the same page with a modal open', () => {
    expect(sig({ labels: ['Get Flight Deals'] })).not.toBe(
      sig({ labels: ['Get Flight Deals'], overlay: 'dialog:enter your email' }),
    );
  });

  it('is stable across re-clicks that reopen the SAME modal (whitespace noise)', () => {
    expect(sig({ overlay: 'dialog:enter your email', labels: ['submit'] })).toBe(
      sig({ overlay: 'dialog:enter  your email', labels: ['submit'] }),
    );
  });

  it('is order-independent for labels and form fields; ignores fragment', () => {
    expect(sig({ labels: ['A', 'B'], formFields: ['input:email:e', 'input:text:n'] })).toBe(
      sig({ labels: ['B', 'A'], formFields: ['input:text:n', 'input:email:e'] }),
    );
    expect(sig({ url: 'https://s.com/x' })).toBe(
      computeStateKey({ url: 'https://s.com/x#top', labels: [], overlay: '', formFields: [] }),
    );
  });
});

describe('RecentStates (bounded)', () => {
  it('flags a re-click that reopens the same state as a no-op', () => {
    const r = new RecentStates();
    r.push('home+modal');
    expect(r.classify('home+modal')).toBe('noop'); // re-click → same state
  });

  it('flags an advancing action, and a loop back to a recent state', () => {
    const r = new RecentStates();
    r.push('s1');
    r.push('s2');
    expect(r.classify('s3')).toBe('advanced');
    expect(r.classify('s1')).toBe('looped'); // back to a recent state
  });

  it('stays bounded — old states fall out of the window', () => {
    const r = new RecentStates(2);
    r.push('a');
    r.push('b');
    r.push('c'); // "a" evicted
    expect(r.classify('a')).toBe('advanced'); // no longer remembered → not a loop
    expect(r.classify('c')).toBe('noop'); // still the most recent
  });
});
