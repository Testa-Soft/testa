/**
 * Typed client for /api/console/*. One place that injects X-API-Key and
 * surfaces a structured error so call sites can render messages without
 * each one re-stringifying response bodies.
 */

const API_KEY =
  (import.meta.env.VITE_CRO_API_KEY as string | undefined) ?? "cro-secret-123";

export interface ApiError extends Error {
  status: number;
  requestId?: string;
  body?: unknown;
}

async function request<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("X-API-Key", API_KEY);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const err = new Error(
      (parsed as { error?: string })?.error ??
        `Request failed (${res.status})`,
    ) as ApiError;
    err.status = res.status;
    err.requestId = (parsed as { requestId?: string })?.requestId;
    err.body = parsed;
    throw err;
  }
  return parsed as T;
}

// ── Audits ────────────────────────────────────────────────────────────────

export interface AuditSummary {
  id: string;
  status: string;
  step: string | null;
  error: string | null;
  startUrl: string | null;
  name: string | null;
  objective: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TaskStatus = "pending" | "running" | "complete" | "failed";
/**
 * Server-derived widening of the persisted status:
 *  - "stale" — the audit's heartbeat hasn't updated; a task still flagged
 *    running is almost certainly a zombie row from a crashed orchestrator.
 *  - "stuck" — heartbeat is alive but this specific task hasn't shown any
 *    LLM call activity for a while; could be a long disk write or a real
 *    hang. Yellow warning, not red.
 */
export type EffectiveStatus = TaskStatus | "stale" | "stuck";

export interface AuditTask {
  id: string;
  name: string;
  status: TaskStatus;
  effectiveStatus: EffectiveStatus;
  staleReason: string | null;
  elapsedMs: number | null;
  lastCallAt: string | null;
  started_at: string | null;
  completed_at: string | null;
  error: string | null;
  metadata: string | null;
}

export interface AuditDetail {
  id: string;
  type: string;
  status: string;
  step: string | null;
  error: string | null;
  metadata: Record<string, unknown>;
  result: unknown;
  createdAt: string;
  updatedAt: string;
  heartbeatAt: string | null;
  heartbeatAgeMs: number | null;
  jobIsStale: boolean;
  tasks: AuditTask[];
  callsByTask: Record<string, number>;
  /** Slug used for screenshot directory paths. May differ from auditId. */
  runId: string;
  manifestSummary: { pageCount: number; manifestUrl: string } | null;
  liveCrawl: {
    pagesCaptured: number;
    latestPageAt: string | null;
    pages: {
      slug: string;
      fullScreenshotUrl: string;
      capturedAt: string;
      sectionCount: number;
    }[];
  } | null;
  children: { id: string; type: string; status: string; createdAt: string }[];
  /** Latest completed roadmap child's full result blob, or null if none. */
  roadmap: RoadmapResult | null;
  /** Id of the child roadmap job whose result is inlined above. */
  roadmapJobId: string | null;
}

/**
 * Shape of a completed roadmap-generation job's result. Mirrors the
 * decisionTreePartialSchema on the server. Optional fields exist because
 * some legacy roadmap rows pre-date later additions.
 */
export interface RoadmapResult {
  id?: string;
  summary?: string;
  totalRevenueImpact?: string;
  rpvImprovement?: string;
  decisionTree?: {
    rootNodeId?: string;
    nodes?: RoadmapNode[];
  };
  holisticStrategy?: unknown;
  variations?: RoadmapVariation[];
}

export interface RoadmapVariation {
  /** Slug of the test idea / decision-tree node this variation belongs to. */
  testSlug?: string;
  /** Semantic slug of the funnel section the variation is changing
   *  (e.g. "checkout-cta", "quiz-question-7"). The section identifier
   *  that downstream engineering should target when implementing. */
  sectionSlug?: string;
  variationUrl?: string;
  hypothesis?: string;
}

export interface RoadmapNode {
  id: string;
  name: string;
  hypothesis?: string;
  rationale?: string;
  impactScore?: number;
  estimatedConversionUplift?: string;
  estimatedRevenueImpact?: string;
  variationUrl?: string;
  branches?: {
    win?: RoadmapBranch;
    loss?: RoadmapBranch;
    inconclusive?: RoadmapBranch;
  };
}

export interface RoadmapBranch {
  analysis?: {
    summary?: string;
    insights?: { title?: string; body?: string }[];
    conclusion?: string;
  };
  /**
   * Multi-channel exploitation plan (POC-style). Numbered sections with
   * bolded sub-headings — Email Marketing, Paid Ads, On-Site, Post-Purchase.
   * Renders as preformatted prose in the UI.
   */
  recommendation?: string;
  nextTest?: {
    testIdea?: string;
    hypothesis?: string;
    rationale?: string;
  };
  interpretation?: string;
  nextNodeId?: string;
}

export interface CallSummary {
  id: string;
  op: string;
  provider: string;
  model: string;
  taskName: string | null;
  promptName: string | null;
  outcome: string;
  error: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  startedAt: string;
  inputBytes: number;
  outputBytes: number;
}

export interface CallDetail {
  id: string;
  auditId: string | null;
  jobId: string | null;
  taskName: string | null;
  provider: string;
  model: string;
  op: string;
  promptName: string | null;
  input: string | null;
  output: string | null;
  outcome: string;
  error: string | null;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  startedAt: string;
}

// ── Prompts ───────────────────────────────────────────────────────────────

export interface PromptInfo {
  name: string;
  label: string;
  stage: string;
  description: string;
  canonical: string;
  override: string | null;
  overrideUpdatedAt: string | null;
  overrideUpdatedBy: string | null;
  active: string;
}

export interface StartAuditInput {
  startUrl: string;
  name?: string;
  objective?: string;
  trafficVolume?: string;
  monthlyTransactions?: string;
  maxPages?: number;
  /** Auto-chain a roadmap pass after analysis. Defaults to true for the
   *  console UI — operators want the full crawl→analysis→roadmap result
   *  in one click without needing to call POST /api/audit/:id/roadmap. */
  autoRoadmap?: boolean;
}

// ── API surface ───────────────────────────────────────────────────────────

export const api = {
  listAudits: () => request<{ audits: AuditSummary[] }>("/api/console/audits"),
  getAudit: (id: string) => request<AuditDetail>(`/api/console/audits/${id}`),
  listCalls: (auditId: string) =>
    request<{ calls: CallSummary[] }>(`/api/console/audits/${auditId}/calls`),
  getCall: (callId: string) => request<CallDetail>(`/api/console/calls/${callId}`),

  startAudit: (input: StartAuditInput) =>
    request<{ auditId: string; status: string }>("/api/audit", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  /**
   * Re-analyse an existing audit using its already-captured screenshots.
   * Skips the browser crawl (~5–10 min saved). Returns a new auditId.
   */
  regenerateAudit: (auditId: string) =>
    request<{ auditId: string; status: string }>(
      `/api/audit/${auditId}/regenerate`,
      { method: "POST" },
    ),

  listPrompts: () => request<{ prompts: PromptInfo[] }>("/api/console/prompts"),
  getPrompt: (name: string) =>
    request<PromptInfo>(`/api/console/prompts/${encodeURIComponent(name)}`),
  savePrompt: (name: string, content: string, updatedBy?: string) =>
    request<{ ok: true; name: string; active: string }>(
      `/api/console/prompts/${encodeURIComponent(name)}`,
      {
        method: "PUT",
        body: JSON.stringify({ content, updatedBy }),
      },
    ),
  revertPrompt: (name: string) =>
    request<{ ok: true; name: string; active: string }>(
      `/api/console/prompts/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),

  replayCall: (
    callId: string,
    body: { systemOverride?: string; modelOverride?: string } = {},
  ) =>
    request<ReplayResult>(`/api/console/calls/${callId}/replay`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  listPresets: () =>
    request<{ presets: PresetInfo[] }>("/api/console/presets"),
  savePreset: (name: string, description?: string, createdBy?: string) =>
    request<{ id: string; name: string; count: number }>(
      "/api/console/presets",
      {
        method: "POST",
        body: JSON.stringify({ name, description, createdBy }),
      },
    ),
  applyPreset: (id: string, updatedBy?: string) =>
    request<{ ok: true; presetId: string; applied: number }>(
      `/api/console/presets/${id}/apply`,
      {
        method: "POST",
        body: JSON.stringify({ updatedBy }),
      },
    ),
  deletePreset: (id: string) =>
    request<{ ok: true; id: string }>(`/api/console/presets/${id}`, {
      method: "DELETE",
    }),
};

export interface PresetInfo {
  id: string;
  name: string;
  description: string | null;
  overrides: Record<string, string>;
  createdAt: string;
  createdBy: string | null;
}

export interface ReplayResult {
  originalCallId: string;
  replayCallId: string;
  model: string;
  systemUsed: string;
  outputText: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  stopReason: string | null;
}
