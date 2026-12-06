# PRD 008 — contracts (collector site/data-quality API, agent → crobot webhooks)

> Status: v1, 2026-12-06. Written before implementation so the collector, the
> agent and crobot build against the same shapes. Change it here first.

Conventions follow the existing collector read API (`/api/v1/health`,
`/api/v1/stats`): plain JSON objects (no envelope), snake_case, types in
`packages/shared-types/src/` (new file `site.ts`), `SERVICE_TOKEN` bearer
auth, errors via `SyncApiError` (`{ error: { code, message, field? } }`).
Dates are `YYYY-MM-DD` (UTC); ranges are inclusive. `project_id` is the
numeric collector project id.

## 1. Collector: site model (`/api/v1/site/*`)

All endpoints: `?from=YYYY-MM-DD&to=YYYY-MM-DD` (max 400 days), optional
`device` (`desktop|mobile|tablet`), `channel` (the `channel` column value).
Inside the raw-retention window (90 days once the TTL migration is live)
answers come from raw events; older days come from the rollups. Each response
carries `source: 'raw' | 'rollup' | 'mixed'`.

### `GET /api/v1/site/{projectId}/pages`

```ts
interface SitePagesResult {
  project_id: number; from: string; to: string; source: 'raw' | 'rollup' | 'mixed';
  pages: Array<{
    page_key: string;            // template, e.g. "/product/:id"
    label: string | null;        // e.g. "PDP" once named
    page_type: string | null;
    example_path: string;        // a normalized path, never a raw visitor URL
    views: number; visitors: number; sessions: number;
    entries: number; exits: number;
    exit_rate: number;           // exits / sessions, 6 dp
    trend: number | null;        // views vs the previous period of equal length, ratio - 1
  }>;
  other: { views: number; visitors: number };  // long tail beyond the template cap
}
```

Sorted by `views` desc. `?limit` default 100, max 500.

### `GET /api/v1/site/{projectId}/transitions?page_key=…`

```ts
interface SiteTransitionsResult {
  project_id: number; from: string; to: string; source: 'raw' | 'rollup' | 'mixed';
  page_key: string;
  inbound:  Array<{ page_key: string | '(entrance)'; sessions: number; share: number }>;
  outbound: Array<{ page_key: string | '(exit)';     sessions: number; share: number }>;
}
```

### `GET /api/v1/site/{projectId}/funnel?steps=…`

`steps` = comma-separated, each `page:<page_key>` or `event:<event_name>`
(2–10 steps). Ordered, within one session, steps may have other pages in
between. `segment` optional: `device` | `channel` | `country`.

```ts
interface SiteFunnelResult {
  project_id: number; from: string; to: string; source: 'raw' | 'rollup';
  steps: string[];
  sampled: boolean; sample_rate: number;      // 1 when not sampled
  rows: Array<{
    segment: string | null;                   // null = all traffic
    counts: number[];                         // sessions reaching each step
    conversion: number[];                     // counts[i] / counts[0], 6 dp
    drop_off: number[];                       // 1 - counts[i] / counts[i-1], [0] = 0
  }>;
}
```

`source: 'rollup'` is only possible for 2-step page→page funnels (from
`page_transitions_daily`); longer funnels need raw data and return
`422 range_outside_raw_retention` when `from` is older than the raw window.

### `GET /api/v1/site/{projectId}/coverage`

```ts
interface SiteCoverageResult {
  project_id: number; from: string; to: string;
  sessions_total: number;              // sessions with any event
  sessions_with_page_view: number;
  page_view_coverage: number;          // ratio, 6 dp
  capped_sessions: number;             // sessions that hit the 50 page-view cap
  bot_share: number;
  tracker_versions: Array<{ version: string; share: number }>;
}
```

### Normalization (shared code)

`packages/shared-types/src/page-key.ts` exports `normalizePath(url): string`
— the same rules the `mv_page_daily` SQL applies (strip query/fragment,
lowercase, trim trailing slash, collapse numeric / UUID / ≥16-char hex
segments to `:id`). A parity test runs the same fixture table through the TS
function and the ClickHouse expression.

## 2. Collector: data-quality (`/api/v1/data-quality`)

### `GET /api/v1/data-quality/{experimentId}?from&to`

Reuses `HealthResult` internals and adds the PRD 008 §5b checks.

```ts
type DqStatus = 'pass' | 'warn' | 'fail' | 'not_applicable';
type DqCheckKey =
  | 'srm' | 'no_exposures' | 'exposure_drop' | 'goal_not_firing'
  | 'goal_broken_in_arm' | 'missing_event_params' | 'metric_unavailable'
  | 'bot_share' | 'outdated_sdk' | 'variation_not_rendering'
  | 'underpowered' | 'overlap';

interface DataQualityResult {
  experiment_id: number; project_id: number; from: string; to: string;
  computed_at: string;                        // ISO timestamp
  status: DqStatus;                           // worst of the checks
  checks: Array<{
    key: DqCheckKey;
    status: DqStatus;
    value: number | null;                     // the measured figure (p-value, share, count, weeks…)
    threshold: number | null;
    detail: Record<string, unknown>;          // per-check evidence, e.g. per-variation counts
  }>;
}
```

Thresholds live in one file (`apps/collector/src/data-quality/thresholds.ts`).
`peeking` is not here: it needs the stop decision, so the agent computes it in W4.

## 3. Agent → crobot webhooks

`POST {CROBOT}/api/internal/agent/webhook`, header
`X-Testa-Agent-Signature: sha256=<hex HMAC of raw body>` with
`AGENT_WEBHOOK_SECRET`. Idempotent on `event_id`. Every body:

```ts
interface AgentWebhook<T extends string, P> {
  event_id: string;            // ULID
  type: T;
  run_id: string;              // agent run id
  project_id: number;          // crobot project id
  experiment_id: number | null;
  occurred_at: string;
  payload: P;
}
```

| `type` | `payload` |
|---|---|
| `run.started` / `run.finished` | `{ workflow: 'W1'…'W8' \| 'audit', status: 'ok' \| 'failed' \| 'partial', error?: string, cost_usd: number, llm_calls: number }` |
| `experiment.captured` (W2) | `{ variations: Array<{ variation_id: number; is_control: boolean; screenshots: { device: string; url: string }[]; change_summary: string; tags: string[]; page_keys: string[] }>, hypothesis: string, hypothesis_source: 'customer' \| 'inferred' }` |
| `data_quality.checked` (W3) | the collector `DataQualityResult` plus `explanations: Record<DqCheckKey, string>` for non-pass checks |
| `experiment.readout` (W4) | `{ verdict: 'winner' \| 'loser' \| 'inconclusive' \| 'invalid', winning_variation_id: number \| null, primary: { metric_key: string; lift: number; ci_low: number; ci_high: number; probability_to_beat: number }, guardrails: Array<{ metric_key: string; status: 'ok' \| 'harmed' }>, learning: string, follow_ups: string[], peeking_warning: boolean }` |
| `site.report` (W5) | `{ week: string, funnel: SiteFunnelResult, anomalies: Array<{ page_key: string; metric: string; value: number; baseline: number; z: number }>, narrative: string, coverage: SiteCoverageResult }` |
| `recommendations.proposed` (W6) | `{ items: Array<{ external_id: string; title: string; hypothesis: string; page_key: string \| null; tags: string[]; ice: { impact: number; confidence: number; ease: number }; est_runtime_days: number \| null; evidence: Array<{ kind: 'funnel' \| 'experiment' \| 'snapshot' \| 'pattern'; ref: string; note: string }>; source: 'w6' \| 'iteration' \| 'audit' }> }` |
| `roadmap.proposed` (W7) | `{ items: Array<{ external_id: string; position: number; planned_start: string \| null }> }` |
| `snapshot.taken` (W1) | `{ snapshot_id: string, pages: number, changed_pages: number, diff_summary: string }` |

All numbers in payloads come from the collector or deterministic agent code,
never from LLM output; LLM output is limited to the string fields named
`*summary`, `hypothesis`, `learning`, `narrative`, `explanations`, `title`,
`follow_ups`.

## 4. crobot → agent

`POST {AGENT}/api/v1/runs` with `Authorization: Bearer <CRO_AGENT_API_KEY>`
(same key as the audit):

```ts
interface RunRequest {
  workflow: 'W1' | 'W2' | 'W3' | 'W4' | 'W5' | 'W6' | 'W7' | 'W8';
  project_id: number;
  collector_project_id: number;
  experiment_id?: number;
  input?: Record<string, unknown>;   // workflow-specific, validated by the workflow's zod schema
  callback_url: string;              // crobot webhook URL above
}
// 202 { run_id: string }
```

## 5. As built in crobot (`feat/agent-insights`, 2026-12-06)

The agent must accept these; they extend, not contradict, §3–4.

- **Run requests** carry both `Authorization: Bearer <key>` and `X-API-Key: <key>` (the audit client uses the latter). `collector_project_id` = crobot `projects.id` (the numeric id analytics uses). `callback_url` = `{AGENT_CALLBACK_BASE_URL | CRO_AUDIT_WEBHOOK_URL | APP_URL}/api/internal/agent/webhook`.
- **Extra `input` keys** the agent's zod schemas must allow: W1 weekly `{ only_if_changed: true }`; W5 after a v2 switch `{ baseline: true }`; W6 after W4 `{ iteration_of_experiment_id }`; W7 on accept `{ recommendation_id, external_id }`; W8 `{ recommendation_id, external_id, title, hypothesis, page_key }`; any run on a v1 experiment (W2, W4) `{ fidelity: 'lite' }`.
- **Webhook responses:** 401 bad/missing signature; 500 when `AGENT_WEBHOOK_SECRET` is unset; 422 bad JSON or envelope; otherwise 202 `{ status: 'processed' | 'duplicate' | 'failed' | 'ignored' }`. Idempotency ledger `agent_webhook_events`; a `failed` event is reprocessed on redelivery. No timestamp check.
- **`agent_runs.status`:** `queued`, `dispatched`, `running`, `ok`, `partial`, `failed`, `dispatch_failed`. `run.*` for an unknown run creates it; `workflow: 'audit'` accepted.
- **Payload handling:** variations not in the experiment are dropped; tags flattened per experiment, staff edits win (`agent_tags` keeps the agent's copy); DQ stored one row per check per UTC day of `computed_at`; `site.report` one row per project per `week`; recommendations upsert by `(project, external_id)` and never overwrite a staff decision; `roadmap.proposed` replaces the whole roadmap; `snapshot.taken` lands in `agent_runs.result.snapshot`; W8 success (`run.finished` ok/partial) marks the recommendation `drafted`.
- **Collector ids (review fix, `28a0287`):** experiment run requests also carry `collector_experiment_id` (crobot experiment `identifier` = the collector's experiment id) and `variations: [{ id, identifier, is_control }]` (`is_control` ⇔ `identifier == 0`); project-level runs carry neither. `experiment.captured` entries need `variation_id` **or** `variation_identifier`; `experiment.readout` accepts `winning_variation_identifier` as well as the id. Unmappable entries are dropped and logged (`AGENT_CAPTURE_UNKNOWN_VARIATIONS`, `AGENT_READOUT_UNKNOWN_WINNER`).
- **Failures and retries (`33abaea`):** a handler failure returns **500** `{status:'failed'}` (amends the 202-always rule above). The agent may retry the same `event_id`; the ledger reclaims a row that is `failed` or stuck in `received` for over 10 minutes (one conditional UPDATE). `processed` is never re-run.
- **Hardening (`26872d9`, `c54d060`):** bodies over 1 MB (`agent.webhook_max_bytes`) get 413 `{error:'payload_too_large'}` before the HMAC check; `run.*` events only match runs of the envelope's `project_id`; an early `run.finished` still triggers the run chain.
- **Agent side (B.4, 2026-12-06):** `run.started` carries `status: 'running'` (crobot validates only `workflow` for this type). `POST /api/v1/runs` returns **409** `{ error: 'run_in_flight', run_id }` when the same (project, workflow, experiment) has a queued/running run younger than 180 min; crobot adopts that `run_id` instead of marking `dispatch_failed`. Run bodies are capped at 64 KB. The agent only posts webhooks to hosts in `AGENT_CALLBACK_ALLOWED_HOSTS` (https, no IP literals / private / `.internal`). The agent retries a webhook for ~24 h (backoff capped at 30 min, `Retry-After` honoured on 429/503); crobot answers **503 + `Retry-After`** (not 202 `duplicate`) while the same `event_id` is still `received` and under 10 minutes old, so an in-progress event is never acknowledged early.
- **crobot → collector:** the project Agent view calls `GET /api/v1/site/{projectId}/pages?from&to&limit=25` with the analytics service token and fails soft ("Page templates unavailable").
- **Triggers:** "planned runtime reached" is approximated by 56 days (`AGENT_MAX_RUNTIME_DAYS`) because crobot stores no planned runtime; "pixel first seen" doesn't exist in crobot, only "project migrated to v2". The same workflow isn't dispatched twice for one project/experiment while one is in flight (stale after 180 min).
