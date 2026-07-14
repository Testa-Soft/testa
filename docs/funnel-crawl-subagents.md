# Funnel-Crawl — specialized subagent dispatch

> Design doc for the LLM-powered subagent layer that sits on top of the generic
> crawl core. Read alongside [funnel-crawl-settle-page.md](./funnel-crawl-settle-page.md),
> [architecture-invariants.md](./architecture-invariants.md), and the crawler
> invariants in agent memory (`crawler-invariants.md`).

## Why

The generic core (`settlePage` + heuristic recipes + Tier-2/Tier-3 LLM) handles
quiz funnels, landing pages, and SaaS sites well. It does **not** reliably
complete a storefront buy-walk: a localized Shopify product page classifies as
`form` (the newsletter signup), the generic recipe submits that form, and the
add-to-cart → cart-drawer → `/checkouts` path is never walked (noreo: 3p/0term).

The fix is **not** more per-domain vocabulary (deliberately rejected — see the
settle-page doc). It is a small **dispatch hierarchy of LLM-powered subagents**,
each carrying domain context for one site category, that the core hands control
to when it structurally recognizes that category.

## The hierarchy

```
Core crawl loop (heuristic-crawl-loop.ts)        ← quiz funnels, landing, SaaS (unchanged)
  └─ when the page is a commerce-ACTION surface:
       ├─ ecommerce subagent      (specificity 10)  ← product → cart → checkout, any platform
       │    └─ shopify subagent   (specificity 20)  ← cart drawer, /checkouts/<token>, localized
       └─ (extensible: add more CrawlSubagents to the registry)
```

A subagent is **not a hardcoded recipe**. It contributes (1) a structural
detector and (2) a domain-specialized system + task prompt; the existing agent
loop (browser tools) then reasons through the page within that context.

## Files (`src/workflows/funnel-crawl/subagents/`)

| File | Role |
|------|------|
| `ecommerce-probe.ts` | `extractEcommerceProbe(page)` — reads structural commerce signals from the live DOM (cart-add forms, `name="add"` controls, product JSON-LD, `og:type=product`, platform globals). Never throws → empty probe on failure. |
| `ecommerce-detect.ts` | Pure `scoreCommerceAction(probe, url)` — confidence + signals. **Confidence is driven by commerce-ACTION signals, never by platform.** jsdom-free, unit-tested (invariant #9). |
| `types.ts` | `CrawlSubagent` interface, `SubagentMatch`, `SubagentTaskContext`. |
| `ecommerce-subagent.ts` | Generic buy-walk subagent + the shared system-prompt base. |
| `shopify-subagent.ts` | Refinement: same action floor, but wins (higher specificity) only when the platform is Shopify; appends Shopify specifics (cart drawer, `/checkouts/<token>`, cross-origin card iframe). |
| `registry.ts` | `SUBAGENTS` array + `selectSubagent()` — picks the most specific matched subagent (ties → confidence). |
| `dispatch.ts` | `maybeDispatchSubagent()` — probe → select → threshold-gate → run the agent loop with the subagent's prompts. |

## The cardinal anti-regression rule

> **Platform presence is NOT a commerce action.**

A quiz/landing page hosted on a Shopify theme has `window.Shopify` and
`cdn.shopify.com` on *every* page. If "is Shopify" triggered dispatch, the buy-
walk would hijack the quiz funnel. So platform contributes **zero** confidence;
only a real add-to-cart control / product identity / cart-or-checkout URL raises
it. Platform merely *routes* an already-matched commerce page to the right
specialist prompt. This is what keeps bioma/perfectbody/ratepunk unregressed.

## How the core decides (two triggers)

Both live in `heuristic-crawl-loop.ts`; both are pure structural decisions, never
domain-name based.

1. **Proactive** (before the generic tiers): when the current page is a *strong*
   commerce-action surface (`confidence ≥ PROACTIVE_THRESHOLD = 0.8`), hand off
   immediately — so the generic `form` recipe never gets to submit the
   newsletter box on a product page. Per-state deduped (`url + headings`).
2. **Stuck escalation** (in the Tier-3 slot): when the generic tiers failed and
   the page carries even a *weak* commerce signal (`≥ STUCK_THRESHOLD = 0.45`,
   e.g. a bare `/products` URL), the specialist gets first crack before the
   generic Tier-3 agent. This is the "detect stuck → analyze → hand off" path.

Both are bounded by `MAX_SUBAGENT_DISPATCHES = 4` per crawl and reuse the
generic `escalateToAgent` machinery (now accepting `systemPrompt` / `taskPrompt`
/ `maxRounds` / `timeoutMs` overrides — defaults preserve generic Tier-3 exactly).

## Terminal recording

The subagent's `take_screenshot(isTerminal=true)` records the checkout directly.
As a safety net, after a dispatch the loop checks `pspSensor.hasEvidence()` and
`promoteLastPageToTerminal()` — so a Shopify `/checkouts/<token>` page whose
card iframe (`shopifycs.com`) loads just after capture is still counted.

## Adding a new subagent

Implement `CrawlSubagent` (detector + two prompt builders) and append it to
`SUBAGENTS`. Give it a `specificity` above any subagent it refines. No loop
changes required.
