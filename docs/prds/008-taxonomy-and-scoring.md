# PRD 008 — experiment tags and recommendation scoring

> Status: v1, 2026-12-06, written by Claude without owner review (owner asked to proceed overnight). Revisit.

Two things the rest of PRD 008 depends on:

- a **fixed tag list**, so experiments are comparable within a project and, anonymized, across clients (§6);
- a **scoring rule** for recommendations that is mostly arithmetic, so the LLM proposes ideas and code ranks them.

## 1. Experiment tags

Every experiment capture (W2) gets tags from these five facets. The LLM
classifies; it must pick from the list (validated by a zod enum). Staff can
correct tags in the staff view, and corrections are stored as training/eval
data.

| Facet | Cardinality | Values |
|---|---|---|
| `page_type` | exactly 1 per page touched | `home`, `category`, `search`, `pdp`, `cart`, `checkout`, `thank_you`, `pricing`, `landing`, `signup`, `login`, `account`, `blog`, `content`, `quiz`, `lead_form`, `other` |
| `element` | 1–3 | `headline`, `body_copy`, `cta`, `hero`, `image`, `video`, `navigation`, `form`, `price_display`, `product_info`, `reviews`, `trust_badges`, `shipping_info`, `urgency`, `popup`, `layout`, `recommendations`, `filters`, `checkout_steps`, `footer`, `other` |
| `lever` (the persuasion principle) | 1–2 | `clarity`, `value_proposition`, `social_proof`, `urgency_scarcity`, `risk_reversal`, `anchoring`, `price_framing`, `friction_reduction`, `personalization`, `visual_hierarchy`, `trust`, `incentive`, `choice_reduction`, `commitment`, `other` |
| `change_type` | exactly 1 | `copy`, `design`, `layout`, `add_element`, `remove_element`, `reorder`, `flow`, `pricing`, `offer`, `redirect` (split URL), `functionality` |
| `scope` | exactly 1 | `single_element`, `section`, `full_page`, `multi_page`, `sitewide` |

Plus two derived, not classified, fields:

- `funnel_stage`: from the page's `page_type` (`home/landing/blog/content` → `acquisition`; `category/search/pdp/pricing/quiz` → `consideration`; `cart/checkout/signup/lead_form` → `conversion`; `thank_you/account/login` → `retention`).
- `vertical`: from the project profile (`ecommerce_fashion`, `ecommerce_other`, `saas`, `lead_gen`, `finance`, `travel`, `education`, `health`, `media`, `other`).

**Anonymized cross-client pattern** = `(vertical, page_type, lever, change_type) → { experiments, wins, losses, inconclusive, median_lift_of_winners }`,
published only when `experiments ≥ 5` from `≥ 3` distinct projects. Nothing
else leaves a project.

Changing the list: add values freely; never rename or delete (map to `other`
plus a migration note), so history stays comparable.

## 2. Recommendation scoring

Each W6 candidate gets an ICE score (1–10 each) plus a feasibility check.
Ranking = `impact × confidence × ease`, ties broken by `est_runtime_days`
ascending. Infeasible ideas are kept but flagged and ranked last.

### Impact (code, from traffic)

`opportunity = monthly sessions reaching the page_key × (1 − page's step conversion)`,
i.e. how many sessions could still be won there. Map to 1–10 by the project's own
percentiles of `opportunity` across its templates (top 10% → 10, etc.), then
adjust for funnel position: `conversion` stage +1, `acquisition` −1 (clamped 1–10).
No traffic data (v1, leads) → impact comes from the LLM, capped at 6.

### Confidence (code, from evidence)

Start at 3, add:

| Evidence | + |
|---|---|
| A measured problem on this page_key (W5 anomaly, high exit vs project median, DQ-clean funnel drop) | +2 |
| Same `lever` + `page_type` won before in this project | +2 |
| Anonymized cross-client pattern with win rate ≥ 40% | +1 |
| Heuristic finding from the snapshot (visual analyst) | +1 |
| Same `lever` + `page_type` lost or was inconclusive here in the last 180 days | −2 |

Clamp 1–10. Every point must cite an `evidence` entry (contract §3); a point
without a citation is dropped.

### Ease (LLM, constrained)

LLM picks from: `copy_only` 9, `css_or_small_dom` 7, `new_element` 5,
`layout_or_multi_element` 4, `flow_or_backend` 2, `requires_dev_team` 1.

### Feasibility (code)

`est_runtime_days = required_sample_per_arm × arms / daily_eligible_sessions`, with
`required_sample_per_arm` from `stats/planning.ts` (baseline = page's current
conversion to the project's primary goal, MDE = project setting, default 10%
relative, α 0.05, power 0.8). Flags:

- `> 56 days` → `infeasible` (suggest a bigger change, a higher-traffic page, or a micro-conversion goal);
- page_key already has a running experiment without a mutex group → `conflict`;
- same idea (same page_key + lever + change_type) proposed and rejected in the last 90 days → suppressed.

### Iterations (from W4)

For a finished experiment: winner → "extend" (same lever, adjacent element or
next funnel page) and "rollout check" (other device/segment). Loser or
inconclusive → "opposite lever" or "bigger version of the same change"
when the test was underpowered. Iterations inherit the parent's evidence
and get +1 confidence if the parent was a winner.

## 3. Eval sets (before any prompt or model change)

- **Tagging:** 50 hand-tagged experiments from staging/demo + v1 history; target ≥ 85% exact on `page_type`/`change_type`, ≥ 70% overlap on `element`/`lever`.
- **Change summary:** 30 before/after pairs, judged by a rubric (mentions every visible change, no invented change, ≤ 2 sentences).
- **Recommendations:** staff accept/reject log becomes the eval: acceptance rate by source and by score band, tracked per release.
