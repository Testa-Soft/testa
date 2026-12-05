# PRD 008 — Testa Agent: experiment memory, data QA, funnel insight, recommendations

> Status: **high-level, decisions recorded** (2026-12-06). Product decisions are in §10; the next step is the P0 move.
> Author: Claude (from 2026-12-05 session with Mantas)
> Depends on: PRD 006 (v2 events + metric modeler), collector read API, crobot Audit/Workflow domain
> Source to port: `~/projects/testa-agent` (CRO audit pipeline, funnel crawler, variation generator, prompt console)

## 1. What we're building

An analysis layer that sits next to the experimentation stack and does the CRO
consultant's routine work for every project:

1. **Remembers** every experiment: what was changed, on which page, why, and how it ended.
2. **Watches** data quality of running experiments and tells the customer when results can't be trusted.
3. **Reads** results and writes the readout and the learning.
4. **Monitors** the customer's funnel (v2 events, not tied to experiments): conversion per step, drop-off, anomalies.
5. **Recommends** what to test next (new tests and iterations of finished ones) and sequences them into a roadmap that their traffic can actually support.

crobot stays the source of truth and the only thing testa-admin talks to.
The agent is a backend service that crobot asks to run workflows.

### Two audiences, one crawler

| | **Leads** (marketing web) | **Clients** (installed Testa) |
|---|---|---|
| Today | CRO audit: quiz → crawl funnel → test ideas → roadmap (paywall/checkout) | Nothing |
| Entry | Marketing-web quiz → crobot `Audit` domain → `CroAgentClient` | Project connected / experiment events / schedule |
| Data we have | Only the public site | Site + v2 events + experiments + results |
| Cadence | One-off | Continuous |
| Output | Audit report (existing shapes: `AuditResult`, `TestIdea`, `RoadmapReport`) | Snapshots, experiment memory, alerts, readouts, recommendations, roadmap |

**The lead audit stays exactly as it is.** It is a revenue funnel, not legacy.
This PRD extends the same crawler and agents to clients; it doesn't replace
the audit. Shared pieces: funnel crawler, page classification, visual
analyst, test synthesizer, roadmap builder, prompt console. Client workflows
add inputs (real funnel data, experiment history) on top of what the audit
already sees.

**Lead → client continuity.** When a lead who had an audit becomes a client,
their audit crawl becomes the project's first site snapshot, and their audit
test ideas become the first recommendations (status `proposed`). The audit
needs to keep the site URL / domain so crobot can link it to the new project.

## 2. Principles

- **Workflows, not a free-roaming agent.** Each job is a fixed pipeline with
  typed inputs and outputs. LLM calls are steps inside it. A chat/coordinator
  agent comes later, and only reads what the workflows produced.
- **Numbers come from code, words come from the LLM.** Statistics, SRM, MDE,
  funnel rates, and anomaly detection are deterministic (collector modeler /
  SQL). The LLM classifies, describes, explains, and generates ideas. It never
  computes or "estimates" a metric.
- **Every claim links to evidence.** A recommendation cites the funnel numbers,
  screenshots, and past experiments it came from. No evidence, no recommendation.
- **The agent proposes, the customer decides.** Nothing goes live on customer
  traffic without a human click (see §4).
- **Crawled content is untrusted data.** Pages we crawl can contain prompt
  injection. Steps that read site content have no tools that write anything.

## 3. Where it lives

```
testa-admin ──▶ crobot /api ──(service token)──▶ apps/agent  (this repo, new)
                   ▲    │                           │  reads
                   │    └── domain events ──────────┤  ├─ collector read API (metrics, funnels, data-QA queries)
                   │        (experiment started,    │  ├─ crobot API (experiments, variations, goals, project context)
                   │         stopped, project       │  └─ customer site (headless browser)
                   │         connected, cron)       │
                   └──── webhook: run finished ◀────┘  writes
                         (recommendations, readouts,   ├─ own Postgres: snapshots, experiment memory, run logs, prompts
                          alerts → crobot tables)      └─ R2: screenshots, DOM digests
```

- **`apps/agent`** in this monorepo: ported `testa-agent` (crawler, visual
  analyst, synthesizer, roadmap, prompt console) plus the new workflows.
- **crobot** triggers runs (domain events + scheduler), stores the
  customer-facing records (recommendations with status, readouts, alerts,
  roadmap), and serves them to admin. Same pattern as today's
  `CroAgentClient` → `AnalysisCompleteHandler` / `AuditMirror`.
- **Agent store** (Postgres, already used by testa-agent) holds working memory
  that only the agent needs: snapshots, page inventory, change descriptions,
  embeddings for "have we tested something like this", LLM call recordings.
- **Collector** gets new read endpoints (funnel steps, data-QA checks). The
  agent never writes to the collector or touches the config API.

### Orchestration: Mastra or the existing engine

testa-agent already has a DAG workflow engine, a job queue, retries, and a
prompt-override console. Mastra adds durable suspend/resume (human approval
mid-workflow), built-in memory/RAG, evals and tracing.

> **Decided 2026-12-05: move as-is, new workflows on Mastra.** No rebuild,
> no clean-up before the move.

Why: of testa-agent's ~31k lines (plus 13k of tests), the value is the
crawler (12.7k: settle-page, ecommerce, dedup, page classification), the tuned
prompts and agents, and the lead audit state machine. The generic framework
Mastra would replace (engine, Claude wrapper, tools, webhooks, CLI) is ~2.5k.
A rebuild re-learns every site quirk and puts the revenue-bearing lead audit
at risk; a clean-up before the move is work with nothing to show for it.

How:

1. **Move it in with its git history** (`git subtree`) as `apps/agent`. It
   stays on Node (Playwright, sharp); the collector staying on Bun is fine.
   Same deploy, same webhooks. Gate: lead audit end-to-end (P0).
2. **Pull the crawler out behind one entry point**:
   `crawl(url, options) → Snapshot`. The audit and W1 both use it.
3. **New client workflows (W1–W8) on Mastra** in the same app, with the
   crawler and existing agents as steps/tools. Mastra's Postgres storage with
   pgvector lines up with §6a.
4. **The audit stays on the old engine** until there's a reason to touch it;
   delete the old engine once the audit has moved to Mastra too.

Files over 400 lines (15, worst `orchestrator.ts` at 2,017) go on an
exemption list for `apps/agent` that only ever shrinks; split each file when
it's next changed.

**Mastra trial (1–2 days) before step 3.** All four must hold:
- prompts edited in the console apply to Mastra agents at runtime;
- Claude direct, Claude via Bedrock and Gemini all work through the AI SDK providers;
- recording and replay of every LLM call (`llm_call_log`) keeps working;
- a workflow can pause for a person's approval and then resume.

If any fails, write the new workflows on the existing ~600-line engine and drop
Mastra. Mastra's agent network/coordinator is only for the later interactive
"ask about my experiments" surface, never for scheduled jobs.

## 4. Automated vs. customer-owned

> **Decided 2026-12-06: staff-only first.** Everything the client workflows
> produce (memory, data-QA alerts, funnel reports, recommendations, roadmap)
> is for Testa's own monitoring, in a staff view (Filament). The "Customer
> does it" column below is done by Testa staff until then. Recommendations
> are the first thing exposed to clients in testa-admin, later, as a paid
> add-on / higher tier.

| Area | Agent does it | Customer does it |
|---|---|---|
| Business context | Drafts a profile from the site (vertical, model, AOV range, key pages) | Confirms it; supplies goals, margins, brand/legal no-go zones, what counts as a conversion |
| Site snapshot | Crawls funnel, classifies pages, screenshots, diffs against last snapshot | Gives access to gated steps (test login, test card / staging checkout) if they want those covered |
| Experiment capture | Renders control + each variation, describes the change, tags it (pricing, social proof, CTA, layout…) | Corrects the hypothesis/tags if wrong (one click) |
| Data quality | SRM, zero/low exposure, goals not firing, tracking gaps, bot share, outdated SDK, variation errors, peeking warnings | Fixes the integration; acknowledges or dismisses alerts |
| Results | Readout: winner / loser / inconclusive, guardrails, sanity of segments, written learning | Decides to ship, iterate, or drop |
| Funnel health | Weekly step rates, drop-off by device/source, anomalies vs baseline | Nothing beyond reading it |
| Recommendations | Ranked ideas with evidence, ICE score, required sample size and runtime at their traffic | Accepts / rejects with a reason (feeds ranking) |
| Roadmap | Sequences accepted ideas into traffic capacity (page conflicts, mutex groups, runtime) | Reorders, approves |
| Building tests | Drafts the variation (variation-generator) as a **paused draft experiment** | Reviews, QA's the preview, launches |

Hard lines for v1: the agent never launches, stops, or changes the traffic of
an experiment, and never ships a winner.

## 5. Workflows

Each workflow: trigger → deterministic gather → LLM steps → validated output →
webhook to crobot. All scoped to one `projectId`.

| # | Workflow | Trigger | Output |
|---|---|---|---|
| W1 | **Site snapshot** | Project connected; weekly; on demand | Screenshots and content of the page templates the site model (§5a) ranks highest, change diff vs last snapshot ("site changed outside experiments" timeline). Leads: heuristic crawl as today |
| W2 | **Experiment capture** | Experiment started / variation edited | Per-variation screenshots, structured change description, taxonomy tags, hypothesis, page type + funnel stage |
| W3 | **Data quality check** | Daily per running experiment; on start (+24h) | Pass/warn/fail per check, plain-language explanation, alert to crobot |
| W4 | **Result readout** | Experiment stopped; decision points (planned runtime reached) | Readout + learning written into experiment memory |
| W5 | **Funnel health** | Weekly per project | Step conversion, drop-off, segment splits, anomalies, narrative. Reads the §5a rollups, never raw `page_view` rows |
| W6 | **Opportunities** | After W5; after W4; on demand | Ranked new tests + iterations, each with evidence links, ICE, sample size / runtime feasibility |
| W7 | **Roadmap** | Monthly; when recommendations are accepted | Ordered plan fitted to traffic capacity |
| W8 | **Variation draft** (later) | Only on an explicit "build this" click (staff now, customer later); never automatic | Paused draft experiment in crobot (DOM changes / split URL) |
| A | **CRO audit for leads** (exists, must keep working) | Marketing quiz / paid audit | Unchanged report. Internally becomes W1 (snapshot, `subject: lead`) + the existing synthesis/roadmap steps |

W3, W4 and W5 are mostly SQL against ClickHouse via the collector; the LLM
only explains. W1, W2 and W6 are LLM-heavy.

## 5a. Site model from traffic (clients only)

For clients we don't need to guess the site structure: the pixel/SDK already
sends a `page_view` for every instrumented page, with the URL, referrer,
session, device, channel and entry data. That tells us **which pages exist,
which ones matter, and how people move between them**. The crawler then tells
us **what's on them**.

| | Traffic (ClickHouse) | Crawler (agent) |
|---|---|---|
| Answers | Which pages exist, how much traffic, entry/exit, paths between pages, by device/channel | What the page looks like and says; what changed |
| Leads | Not available (no Testa installed) | Heuristic discovery, as today |
| Clients | Drives everything | Snapshots one representative URL per important template |

### Retention: 90 days of raw page views (decided 2026-12-06)

Today migration `024_events_ttl_pageview_13m.sql` deletes `page_view` rows
with `in_experiment = 0` after **1 day** (confirmed on local ClickHouse;
confirm on staging and prod). That limit was a cost choice (task 1.8,
migration `011`) made when nothing used those rows. The agent now does, so:

- **Non-experiment page views are kept 90 days** (new migration, `MODIFY TTL`
  `INTERVAL 1 DAY` → `INTERVAL 90 DAY` for `page_view AND in_experiment = 0`).
  Experiment page views stay at 13 months, everything else at 13 months.
- **Only applies from the day it ships**; rows already deleted are gone. Ship
  it first in phase PS.
- **Within 90 days, work on raw events.** New funnels, segments and drop-off
  can be defined after the fact and run over the last quarter, sampled where
  the volume needs it (PRD 002's approach). W5 baselines use 8–12 weeks of
  the same weekday.
- **Beyond 90 days, rollups.** Only for long-term trends (13 months).
- **Before shipping:** measure the cost on prod: yesterday's non-experiment
  page-view count and compressed bytes per row from `system.parts`, × 90.
  Estimate: 60–120 bytes per row, so about 2–4 GB per 10M page views a month.
- **Privacy:** these rows link a pseudonymous visitor id to visited URLs.
  The privacy policy and DPA must state 90-day retention before the
  migration reaches prod.

### PRD 002 (decision 11)

PRD 002 chose no sessions/journey table and no materialized view: journeys
are analysis-time queries over a sample of raw events, with URL-template
extraction deferred to crobot. With 90-day raw retention that still holds
for everything inside 90 days. The only addition is two small rollups for
history beyond 90 days (below). The template dictionary stays "learned, then
verified by staff", as PRD 002 intended.

### Rollups (collector, new migrations)

1. **`mv_page_daily`** (materialized view, written at insert time, so the TTL
   doesn't matter). A view runs SQL per row and can't call the TypeScript
   normalizer, so it keys on a **SQL-normalized path**: query and fragment
   stripped, lowercased, trailing slash dropped, numeric / UUID / long-hex
   segments collapsed with `replaceRegexpAll` (`/product/123` →
   `/product/:id`). Per `project_id`, day, `norm_path`, `device_type`,
   `channel`: page views, unique visitors, sessions, entries
   (`url = entry_url`). Bots (`is_bot = 0`) and the agent's own crawler
   excluded. Slug paths (`/blog/how-to-x`) stay one row each here, so this
   table is high-cardinality for content-heavy sites.
2. **`page_transitions_daily`** (nightly batch job over raw events, needs session order): per
   project, day, `from_path` → `to_path` (normalized as above): sessions,
   plus exits (`to = ∅`). This is the real funnel graph.
   - It only processes **closed sessions** (last event more than 30 minutes
     old), is idempotent per `session_id`, and keeps a watermark, so reruns
     and overlapping windows never double-count.
   - With 90-day raw retention there's no race: it runs nightly over
     yesterday's closed sessions and can be rerun or backfilled for any day
     in the last 90.
3. **`page_keys`** (mapping, applied when rollups are read, not when written):
   `norm_path` pattern → template (`page_key`), label, optional `page_type`,
   first/last seen, `verified_by` / `verified_at`.

### Path → page template (`page_key`)

`scrubUrl` has already redacted PII and scrubbed query params; the view has
collapsed obvious ids. The template step, run periodically over the distinct
paths in the rollup, does the rest:

- collapse slug segments once a prefix has many distinct children
  (`/blog/:slug`);
- cap templates per project (e.g. 500); the long tail goes into `other`;
- the agent may propose merges and names ("PDP", "category", "checkout step
  2") and `page_type`; staff verify. A customer-supplied `page_type` on the
  event (the pixel already accepts it) wins.

Reading a rollup = join it with `page_keys` and group by `page_key`, so a
template change applies to all history.

### Which real URLs the crawler may open

W1 picks a representative URL per template from visitors' real URLs.
`scrubUrl` doesn't remove tokens inside the path (password-reset and magic
links, order confirmations, account pages), and opening one could use up a
token or show someone else's data. A URL is eligible only if:

- at least 20 distinct visitors hit that exact URL;
- it doesn't match the denylist (account, login, signin, reset, token,
  verify, order, confirmation, thank-you, unsubscribe, invoice, and any
  path segment that looks like a long random token);
- it's fetched with GET only, no cookies, no form submission.

### How the agent uses it

- **W1:** pick the top templates by traffic plus every template on a path to
  a conversion, then snapshot one representative URL each, per device. No
  more blind discovery for clients.
- **W5:** funnel steps and drop-off come from `page_transitions_daily`;
  segment splits from `mv_page_daily`; anomalies are a week-over-week and
  same-weekday baseline comparison done in code.
- **W6:** "high traffic + high exit + no experiment in 90 days" is a
  candidate, before any LLM is involved.
- **W2:** an experiment's URL rules are mapped to `page_key`s, so we know
  which template (and how much traffic) each experiment touches.

### Coverage limits (shown next to every result)

- Only pages with the pixel/SDK appear. npm-SDK sites may not emit a
  `page_view` on every route (check per project: share of sessions with a
  `page_view` vs. sessions with any event).
- The pixel caps page views at 50 per session, so very long sessions are cut short.
- Consent: before consent, cookies are session-scoped, so cross-session paths
  are undercounted.
- v1 projects have no page views at all.

### Access

The agent never queries ClickHouse directly. New collector read endpoints
(service-token auth, project-scoped), all returning rollups only:

| Endpoint | Returns |
|---|---|
| `GET /api/v1/site/{projectId}/pages?from&to&device&channel` | Templates with views, visitors, entries, exits, trend |
| `GET /api/v1/site/{projectId}/transitions?from&to&page_key` | Edges in and out of a template |
| `GET /api/v1/site/{projectId}/funnel?steps=…&from&to&segment` | Step counts and conversion for an ordered list of `page_key`s / events |
| `GET /api/v1/site/{projectId}/coverage` | Instrumentation coverage figures above |

## 5b. Data-quality checks (W3)

Part of this already exists: the collector's experiment health view
(`apps/collector/src/health/`, PRD-006 §6.5) computes per-event status,
required-parameter coverage, metric availability and SRM (chi-square,
healthy while p ≥ 0.001), and `stats/planning.ts` has sample-size math. W3
reuses these and adds the checks below. Every check is computed in code; the
LLM only writes the explanation and the suggested fix.

| Check | Rule (first version) | Severity |
|---|---|---|
| SRM | Existing health SRM, p < 0.001 | fail |
| No exposures | 0 exposures 24h after start | fail |
| Exposure drop | Daily exposures < 50% of the 7-day median | warn |
| Goal not firing | Primary goal 0 conversions in all arms after ≥ 1,000 exposures per arm | fail |
| Goal broken in one arm | One arm's goal rate < 20% of the others, other arms normal | fail (likely a variation bug) |
| Missing event params | Existing health param coverage < 95% | warn |
| Metric unavailable | A chosen metric's required events are missing (existing `METRIC_EVENTS`) | fail |
| Bot share | `is_bot` share of experiment traffic > 20% | warn |
| Outdated SDK | `tracker_version` below the oldest supported version | warn |
| Variation not rendering | Exposure recorded but no `page_view` on the variation's page in the same session for > 10% of exposures | warn |
| Underpowered | At current traffic, required sample size (planning.ts, project MDE default) needs > 8 weeks | warn |
| Peeking risk | Experiment stopped before its planned sample size with a "winner" | warn (W4) |
| Overlap | Another running experiment on the same `page_key` without a mutex group | warn |

Thresholds start as constants in one file and become per-project settings
once staff have seen them on real projects. Each result is stored with the
day, so a check flapping between pass and fail is visible.

## 5c. crobot side

crobot owns ids, triggers and everything staff (later customers) see.

**Tables** (MySQL, `App\Domain\Insights`, new domain):

| Table | Holds | Written by |
|---|---|---|
| `agent_runs` | workflow, project, experiment, status, started/finished, cost, agent run id | crobot on dispatch, webhook on finish |
| `experiment_insights` | experiment's capture summary (change description, tags, hypothesis, screenshot URLs), readout verdict + learning | W2, W4 webhooks |
| `data_quality_results` | experiment, day, check, status, value, explanation | W3 webhook |
| `site_reports` | project, week, funnel summary, anomalies, narrative | W5 webhook |
| `recommendations` | project, title, hypothesis, evidence links, page_key, ICE, est. runtime, status (`proposed`/`accepted`/`rejected`/`drafted`/`running`/`done`), reject reason, source (`audit`/`w6`/`iteration`) | W6 webhook, staff actions |
| `roadmap_items` | project, recommendation, position, planned start | W7 webhook, staff edits |

Agent-internal data (snapshots, pages, embeddings) stays in the agent (§6a);
crobot stores ids and URLs to it.

**Triggers:**

| Event in crobot | Workflow |
|---|---|
| Project switches to v2 / pixel first seen | W1, then W5 baseline |
| Experiment started; variation edited while running | W2 |
| Daily scheduler, per running v2 experiment | W3 |
| Experiment stopped; planned runtime reached | W4, then W6 (iterations) |
| Weekly scheduler, per active v2 project | W1 (if the site changed), W5, W6 |
| Monthly scheduler; recommendation accepted | W7 |
| Staff clicks "build this" | W8 |
| Lead quiz (unchanged) | CRO audit |

The schedulers run in crobot (Laravel scheduler), so pausing a project or
the feature is one place. The project flag `agent_enabled` (staff-only for now)
gates everything except the lead audit.

**Staff view (Filament):**

- Project page, "Agent" tab: latest site report, page templates with traffic,
  recommendations (accept/reject with reason), roadmap.
- Experiment page: capture (before/after screenshots, tags, hypothesis, with
  edit), data-quality history, readout.
- Global "Data quality" list: every failing check across projects, newest first.
- Agent runs list: status, cost, link to the agent's LLM-call recording.

## 6. Experiment memory (the core asset)

One record per experiment, built by W2 and completed by W4:

- **What:** page(s), element, before/after screenshots, change description, taxonomy tags
- **Why:** hypothesis (from the customer or inferred), source recommendation if any
- **How it ran:** dates, traffic, SDK/pixel, data-quality verdict history
- **Outcome:** primary + guardrail results (from the modeler), verdict, learning, follow-ups
- **Context:** site snapshot at start, concurrent experiments, site changes during the run

Queries it must answer: "what pricing tests did we run and how did they do",
"have we tested social proof on the PDP", "what changed on the checkout since
March". Structured filters first, embeddings for similarity.

**Cross-client learning** (e.g. "anchoring on SaaS pricing pages won 4 of 7")
is **allowed, anonymized and aggregate only** (decided 2026-12-06). It may use
normalized taxonomy tags, page type, vertical and verdicts. It must never use
another client's screenshots, copy, domain or name, and a recommendation never
reveals which client a pattern came from. It needs a clause in the ToS/DPA
before clients see recommendations built on it. Tags must stay normalized
(fixed taxonomy, not free text) for this to work.

## 6a. Storage: where snapshots and experiment records live

> **Decided 2026-12-05: Option A** (agent Postgres + pgvector + R2; crobot mirrors customer-facing records only).

**Today:** testa-agent keeps job state, analyses, roadmaps, LLM call logs and
prompt overrides in its own Postgres; screenshots sit on a Fly volume
(`/app/storage`); crobot mirrors the finished audit into its `Audit` model
(`AuditMirror`) because the public API reads from there. That split already
works; the question is whether to extend it or move everything into crobot.

| Option | How | For | Against |
|---|---|---|---|
| **A. Agent Postgres + R2, crobot mirrors** (extend today) | Snapshots, pages, captures, embeddings in agent Postgres (pgvector); blobs in R2; crobot stores only customer-facing records (recommendations, readouts, alerts, roadmap) + ids pointing at agent data | Same pattern as the audit today; vector search; crobot stays lean; agent can read its own memory without round trips | Two stores to keep in sync; admin needs crobot to proxy any snapshot detail |
| **B. Everything in crobot MySQL + R2** | Agent is stateless; posts everything back to crobot | One source of truth; Filament gets it for free | MySQL has no vector search; big JSON in MySQL; every agent read is a crobot API call; crobot schema churn for agent internals |
| **C. ClickHouse** | Snapshots/captures as rows next to events | Close to metrics | Wrong tool: documents, updates and joins on mutable records are painful |

**Chosen: A.** Ownership rule: crobot owns identity (project,
experiment, variation ids) and anything the customer sees or changes status
on; the agent owns everything it produced to get there, keyed by crobot ids.
Screenshots move from the Fly volume to R2 in both cases (volume doesn't
scale to weekly snapshots across all clients, and isn't shareable via URL).

Sketch of the agent-side records:

- `site_snapshot` (id, subject = `lead:{auditId}` | `project:{projectId}`, domain, taken_at, trigger, dom_digest, diff_from)
- `snapshot_page` (snapshot_id, url, page_type, funnel_stage, screenshot keys per device, text digest, observations)
- `experiment_capture` (crobot experiment_id + variation_id, snapshot_id, before/after screenshots, change description, tags, hypothesis, embedding)
- `experiment_outcome` (experiment_id, verdict, modeler result reference, learning, follow-ups)

Retention: lead snapshots expire after 6 months unless the lead becomes a
client; client snapshots are kept for the life of the project.

## 7. v1 vs v2

Funnel health, data QA and modeler-based readouts need v2 events in
ClickHouse. v1 projects only have `leads` / `lead_completed_goals`.

- v2: all workflows.
- v1: W1 snapshot, W2 capture (variation rendering via the v1 script is
  harder; may be screenshot-only), W4 from v1 results with lower fidelity, W6
  without funnel evidence. No W3/W5.

Version decisions go through `ExperimentVersionResolver` in crobot, as usual.

## 8. Guardrails

- **Our crawler must not pollute customer data.** Identify the agent's browser
  (UA/header) and drop it in the edge bot filter; never count its exposures.
- **Crawling real visitor URLs.** Only URLs that pass the §5a eligibility
  rule (enough distinct visitors, not on the token/account denylist, GET
  only, no cookies).
- **Privacy.** Don't crawl authenticated pages unless the customer provides a
  test account; blur/skip PII in screenshots; nothing personal goes to the
  agent store. Same rules as the collector (no IPs, scrubbed URLs).
- **Tenant isolation.** Every tool call is scoped to a `projectId` from the run
  context, never from model output.
- **Cost.** Per-project monthly LLM budget; cheap models for classification and
  diffing; skip W1/W2 LLM steps when the DOM digest hasn't changed.
- **Quality.** Golden-set evals for change description, readout, and
  recommendation relevance before each prompt/model change; LLM call recording
  (exists in testa-agent) for replay.

## 9. Phases

| Phase | Scope | Value on its own |
|---|---|---|
| **P0 Port** ([tasks A.0–A.8](../../tasks/README.md#phase-a--testa-agent-move-prd-008-p0)) | Move testa-agent into `apps/agent`; align to repo standards (strict TS, Biome, 400-line files); crobot points at the new deploy. **Gate:** the lead audit runs end-to-end on the marketing web (quiz → results → roadmap → paywall) against the new deploy, with the same webhook payloads crobot handles today | One repo; leads see no difference |
| **P0.25 Mastra trial + crawler entry point** | 1–2 day Mastra trial (§3); pull the crawler out behind `crawl(url, options) → Snapshot` | Go/no-go on Mastra; one crawler for the audit and clients |
| **PS Site rollups** (start now, independent of P0) | §5a, in this order: (1) measure cost on prod, privacy policy/DPA updated, 90-day TTL migration; (2) `mv_page_daily`, `page_keys`, nightly `page_transitions_daily`; (3) collector `/site/*` endpoints | Stops losing whole-site traffic after 1 day; a quarter of raw data ready when W1/W5 arrive |
| **P0.5 Storage** | Snapshot + experiment-record schema (§6a); screenshots off the Fly volume onto R2; lead audits write snapshots too | Every crawl from here on is kept |
| **P1 Memory** | W2 capture + W4 readout + experiment history in the staff view | "What did we test and what happened" |
| **P2 Data QA** | W3 (§5b) reusing collector health, `data_quality_results` + Filament list (§5c) | Staff catch broken tests within a day |
| **P3 Funnel** | W5 + W1 snapshots driven by the site model (needs PS) | Weekly health report |
| **P4 Recommend** | W6 + W7 + accept/reject feedback loop | Roadmap |
| **P5 Build** | W8 draft variations; interactive "ask about my program" agent | Faster test creation |
| **P6 Expose** | Recommendations in testa-admin for the paid tier; ToS/DPA clause for cross-client learning | First client-facing value |

P1 and P2 are independent and can run in parallel once P0 lands. PS doesn't
depend on the agent at all and should start first: every day without it is a
day of whole-site traffic that can't be recovered.

## 10. Open decisions

1. ~~**Port vs. rebuild**~~ decided: move as-is, new workflows on Mastra after a trial (§3).
2. ~~**Runtime**~~ decided: `apps/agent` stays on Node.
3. ~~**Storage**~~ decided: Option A (§6a). Still open: lead snapshot retention period.
4. ~~**Staff-first?**~~ decided: staff-only monitoring first; recommendations exposed to clients later (§4, P6).
5. ~~**Cross-client learning**~~ decided: anonymized, aggregate only (§6).
6. ~~**Pricing**~~ decided: paid add-on / higher tier when exposed.
7. ~~**Auto-drafting**~~ decided: only on an explicit click, never automatic (W8).
8. **Model provider** (default, not discussed): keep testa-agent's multi-provider fallback router (Claude direct, Bedrock, Gemini) as-is; choose models per step. Upgrading the pinned models (e.g. `claude-sonnet-4-5`) is a separate eval-gated change.
9. **Lead snapshot retention** (default, not discussed): 6 months, unless the lead becomes a client, in which case the snapshot is kept with the project.
10. ~~**Non-experiment page-view retention**~~ decided: 90 days raw, 13-month
    rollups, nightly transitions job (§5a). Needs a prod cost check and a
    privacy policy/DPA update before it ships.
11. **Rollups vs. PRD 002** (open, smaller now): with 90-day raw retention,
    PRD 002's "query raw events" approach covers the last quarter. The only
    departure left is two rollups (`mv_page_daily`, `page_transitions_daily`)
    for history beyond 90 days, plus keeping `page_keys` in the collector
    rather than crobot. Recommendation: accept.
