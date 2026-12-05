/**
 * Global concurrency gate for headless Chromium launches.
 *
 * Why:
 *   Every CRO audit and every standalone funnel-crawl launches its own
 *   headless browser. Nothing bounded how many ran at once, so N concurrent
 *   audits meant N concurrent Chromium instances — each holding a real page
 *   open for 5–10 minutes. Under load that exhausts memory/CPU on the box
 *   long before any LLM limit is hit. This gate is the crawl-side analogue of
 *   the LLM provider gates: a hard ceiling on live browsers process-wide.
 *
 * Unlike the LLM gates (which wrap a single short HTTP call via p-limit), a
 * browser slot must be HELD for the whole crawl — launch → drive → close — so
 * this exposes acquire/release semantics rather than a function wrapper.
 *
 * Tunable: `BROWSER_LAUNCH_CONCURRENCY` (default 2, via config `GATES`).
 */

import { GATES } from '../config.js';

class CountingSemaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly capacity: number) {
    this.available = capacity;
  }

  /** Acquire a slot, waiting if none is free. Resolves with a one-shot release. */
  async acquire(): Promise<() => void> {
    if (this.available > 0) {
      this.available -= 1;
      return this.makeRelease();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.available -= 1;
    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return; // idempotent — safe to call in a finally after a throw
      released = true;
      this.available += 1;
      const next = this.waiters.shift();
      if (next) next();
    };
  }

  /** In-flight (held) slot count — for tests / observability. */
  activeCount(): number {
    return this.capacity - this.available;
  }

  /** Queued waiter count — for tests / observability. */
  pendingCount(): number {
    return this.waiters.length;
  }
}

const gate = new CountingSemaphore(GATES.browserConcurrency);

/**
 * Acquire a browser slot. Call the returned release function once the browser
 * is closed — always from a `finally` so a crawl that throws still frees its
 * slot:
 *
 *   const release = await acquireBrowserSlot();
 *   try {
 *     const browser = await chromium.launch(...);
 *     try { ...crawl... } finally { await browser.close(); }
 *   } finally { release(); }
 */
export function acquireBrowserSlot(): Promise<() => void> {
  return gate.acquire();
}

/** For tests / observability — configured cap. */
export function getBrowserGateConcurrency(): number {
  return GATES.browserConcurrency;
}

/** For tests / observability — held + queued count. */
export function getBrowserGateActive(): number {
  return gate.activeCount() + gate.pendingCount();
}
