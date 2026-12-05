# Funnel-Crawl — `settlePage()` primitive (generic, zero per-domain)

> Design doc for the wait / overlay / terminal-sense rework.
> Read alongside [architecture-invariants.md](./architecture-invariants.md) and
> the crawler invariants in agent memory (`crawler-invariants.md`).

## Why

Three live sites failed for three *different* reasons, each fixable with an
**infrastructure-level** signal (no per-domain, no per-platform, no localized
button text):

| Site | Symptom | Root failure | Generic signal that fixes it |
|------|---------|--------------|------------------------------|
| flights.ratepunk.com | loader never resolves; crawler iterates on a spinner | relies on Playwright `networkidle` (needs **0** in-flight for 500ms); a long-poll/analytics socket keeps it >0 forever | tolerant network-idle (≤N in-flight) + `aria-busy` / spinner-gone DOM check + hard cap |
| noreo.lt | 3 pages, never adds to cart | a delayed newsletter/discount modal **covers the page** and blocks every click | pointer hit-test at viewport center → classify topmost overlay → auto-dismiss noise; background `addLocatorHandler` monitor for overlays that appear at 5/10/15s |
| perfectbody.me/v2 | walks funnel to `/payment` but records **0 terminals** | terminal recognition is coupled to DOM classification + which tier reached it; the card form is a cross-origin PSP iframe with no DOM fields, and the page URL drifted so it was skipped | passive PSP network listener (Stripe/Adyen/PayPal/Primer/Shopify-vault **iframe & payment-API hosts**) → "is terminal" decoupled from classification and from the tier |

## The primitive

One generic `settlePage(page, opts)` is called after **every** navigation and
every action. It runs three stages; each stage is pure infrastructure
(ARIA attributes, pointer hit-testing, PSP host suffixes, multimodal judgment):

```
settlePage(page)                       psp-sensor (attached once, passive)
  ├─ 1. waitForNetworkSettle()   ◄── tolerant idle + aria-busy + cap
  ├─ 2. preparePageForCrawling() ◄── (existing) neuter target=_blank/window.open
  └─ 3. resolveOverlays()        ◄── hit-test center → classify → dismiss noise,
                                      return any *conversion* overlay to the loop
```

Terminal sensing is **not** a stage of `settlePage` — it is a passive,
always-on listener (`attachPspSensor`) plus an optional screenshot judge.
This is the "decouple is-terminal from which tier reached it" requirement:
any page, reached by any tier (heuristic / Tier-2 / Tier-3 / branch-pop), is a
terminal the instant a PSP payment frame or payment-API request is observed on
it.

### Stage 1 — `waitForNetworkSettle()` (`browser/network-settle.ts`)

- Counts in-flight requests via `page.on('request'|'requestfinished'|'requestfailed')`
  (listeners attached/detached per call — no shared mutable state).
- "Settled" = in-flight ≤ `idleTolerance` (default **2**) AND the page is not
  busy (`<body aria-busy>`, `[role=progressbar]`, visible `[class*=spinner|loading]`)
  for a stable `idleMs` window. Hard `capMs` ceiling so SSE / websockets / a
  stuck loader can never block the crawl.
- Returns `"idle" | "capped"` for logging. Distinguishes *loading* from *stuck*
  before the loop's stuck/iteration counters ever run.
- Pure helper `isPageBusy`'s logic mirrored as a jsdom-testable predicate
  (invariant #9).

### Stage 2 — overlay resolution (`browser/overlay-monitor.ts`)

- `resolveOverlays(page)`: `document.elementFromPoint(cx, cy)` at viewport
  center → walk up to the nearest fixed/absolute, high-z, large-coverage
  ancestor (a real blocking overlay) → classify by **contents**:
  - **conversion** — contains a checkout / add-to-cart / pay control or a PSP
    iframe ⇒ *this is the funnel*. Never dismissed; returned to the loop to act
    within / capture.
  - **consent** — cookie/consent/privacy text ⇒ dismissed (existing
    `dismissPopups` is reused for the actual click/removal).
  - **promo** — newsletter / discount / exit-intent (email capture, coupon,
    "subscribe") ⇒ dismissed to unblock the conversion path.
  - `null` — center is page content, no blocking overlay.
- `registerOverlayMonitor(page, logger)`: registers a Playwright
  `addLocatorHandler` on `dialog[open], [role=dialog], [aria-modal=true]` so
  overlays that appear **at any time** (delayed 5/10/15s newsletter modals,
  exit-intent) are auto-dismissed *before* they block an action — but only when
  the handler re-classifies them as consent/promo. A conversion overlay is left
  untouched. Registered once per crawl.

  **Classification is content-based and language-agnostic**: consent matches the
  existing multilingual `COOKIE_CONSENT_TEXT_RE`; conversion matches structural
  purchase signals (`input[type=password]`-free checkout/add-to-cart/pay
  controls, PSP iframes); promo is the residual blocking overlay. No per-site
  selectors.

### Stage 3 — terminal sensing (`crawler/psp-sensor.ts`)

- `attachPspSensor(page)` listens to `request` / `framenavigated` and records a
  PSP host hit **only** when the request is a payment surface, not an analytics
  beacon: `resourceType ∈ {sub_frame, document, xhr, fetch}` to a known PSP host
  suffix. This excludes `script`/`image`/`beacon` loads (e.g. `js.stripe.com`
  fraud telemetry on a landing page) → far fewer false positives.
- Host suffixes are **payment platforms, not sites** (explicitly allowed by the
  research — "PSP host suffixes"): stripe (`js.stripe.com`, `checkout.stripe.com`,
  `api.stripe.com`), `paypal.com`/`paypalobjects.com`, `adyen.com`,
  braintree, `klarna.com`/`klarnacdn.net`, `mollie.com`, `checkout.com`,
  `razorpay.com`, `squareup.com`, `primer.io`, Shopify card vault
  `shopifycs.com`, `pay.google.com`, `payments.amazon.com`.
- Evidence is scoped to the **current page**: reset on main-frame
  `framenavigated`, so "terminal" means "a payment surface loaded on *this*
  state", not "we saw Stripe once this crawl".
- The loop ORs `pspSensor.hasEvidence()` into `isTerminal` with reasoning
  `PSP payment surface: <host>`. This is what records perfectbody's `/payment`
  (Primer iframe) and a Shopify card step regardless of classification.
- **LLM-as-judge fallback** (`crawler/terminal-judge.ts`, optional): the
  existing Tier-2 `askLlm()` already returns an `isTerminal` verdict from the
  snapshot; a screenshot judge is added for the narrow ambiguous case (PSP-ish
  context but no decisive DOM/network signal) and invoked sparingly to avoid
  cost/regression.

## Invariant compliance

- **#1 (screenshot every state)** — only *consent* and *promo* overlays are
  dismissed, and only to unblock the conversion path; *conversion* overlays are
  preserved and captured. Trade-off: an auto-dismissed promo modal may not get
  its own screenshot if the background monitor fires it away before the loop
  captures — accepted, because the mission (#10, reach payment) outweighs a
  promo screenshot, and noreo's failure was *being blocked*, not missing a promo
  shot. Documented here so it isn't "fixed" back into a regression.
- **#3 / #10 (walk funnels / find every path to payment)** — directly advanced:
  unblocking overlays + decoupled terminal sensing.
- **#5 / #6 (never throw, warn on swallow)** — every `page.evaluate` and every
  listener is wrapped; failures degrade to "not busy / no overlay / no evidence"
  and log, never throw.
- **#9 (jsdom-tested mirror of evaluate logic)** — `isPspHost`,
  `classifyOverlayData`, `isPageBusyData` are pure, exported, unit-tested; the
  in-`evaluate` code mirrors them.
- **#11 (per-state dedupe)** — unchanged; terminal sensing only flips
  `isTerminal`, capture/dedupe keying is untouched.

## Explicitly NOT done (per instruction)

No `ecommerce-vocab.ts`, no `product` page type, no site-mode detector, no
localized button vocabulary, no Shopify-URL terminal regex. All signals are
infrastructure-level. If a localized add-to-cart button is sliced past the
snapshot cap on a foreign storefront, that is reported as a known limitation,
not patched with per-language text.
