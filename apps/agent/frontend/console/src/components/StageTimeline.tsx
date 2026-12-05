import { useEffect, useState } from "react";
import { AlertTriangle, Clock } from "lucide-react";
import type { AuditTask } from "../lib/api";
import { StatusPill } from "./StatusPill";
import { cn } from "../lib/cn";

const STAGE_ORDER: Record<string, number> = {
  crawl: 0,
  "visual-analysis": 1,
  classification: 2,
  manifest: 3,
  "competitive-researcher": 4,
  "insights-aggregator": 5,
  "test-synthesizer": 6,
  "decision-tree": 7,
  "variation-generation": 8,
  "webhook-delivery": 9,
};

function formatDuration(ms: number | null | undefined): string {
  // Defensive: a malformed timestamp from upstream can produce NaN — we'd
  // rather show "—" than render literal "NaNm NaNs" to the user.
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.floor(s % 60);
  return `${m}m ${rem}s`;
}

/**
 * Re-rendering hook that fires once per second. Used to tick live duration
 * counters on running tasks without making each row maintain its own
 * timer.
 */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const handle = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(handle);
  }, [active]);
  return now;
}

export function StageTimeline({
  tasks,
  callsByTask,
  selectedTask,
  onSelect,
}: {
  tasks: AuditTask[];
  callsByTask: Record<string, number>;
  selectedTask: string | null;
  onSelect: (name: string) => void;
}) {
  // Backwards-compat: if the backend hasn't been redeployed since the
  // effectiveStatus/staleReason/elapsedMs fields were added, fall back so
  // the UI renders against an older response shape rather than a blank page.
  const normalized = tasks.map((t) => ({
    ...t,
    effectiveStatus: t.effectiveStatus ?? t.status,
    staleReason: t.staleReason ?? null,
    elapsedMs:
      t.elapsedMs ??
      (t.completed_at && t.started_at
        ? new Date(t.completed_at).getTime() - new Date(t.started_at).getTime()
        : null),
    lastCallAt: t.lastCallAt ?? null,
  }));

  const sorted = [...normalized].sort((a, b) => {
    const ao = STAGE_ORDER[a.name] ?? 99;
    const bo = STAGE_ORDER[b.name] ?? 99;
    if (ao !== bo) return ao - bo;
    return a.name.localeCompare(b.name);
  });

  // Tick once per second only if any task is in a live state — avoids
  // the cost of re-rendering completed audits.
  const hasLive = sorted.some(
    (t) =>
      t.effectiveStatus === "running" ||
      t.effectiveStatus === "stuck" ||
      t.effectiveStatus === "pending",
  );
  const now = useNow(hasLive);

  if (sorted.length === 0) {
    return (
      <div className="text-sm text-slate-500 py-4">
        No tasks recorded for this audit yet.
      </div>
    );
  }

  return (
    <ol className="space-y-1">
      {sorted.map((t) => {
        const calls = callsByTask[t.name] ?? 0;
        const active = selectedTask === t.name;
        const webhook = parseWebhookMeta(t.metadata);
        const isLive =
          t.effectiveStatus === "running" || t.effectiveStatus === "stuck";

        // For live tasks, recompute elapsed against the ticking `now` so the
        // counter increments visibly. For completed/failed tasks the server
        // already gave us the final elapsedMs; trust it. Use Number.isFinite
        // throughout — a malformed timestamp must not bleed NaN into the UI.
        let liveElapsed: number | null = null;
        if (isLive && t.started_at) {
          const startedMs = new Date(t.started_at).getTime();
          if (Number.isFinite(startedMs)) {
            liveElapsed = now - startedMs;
          }
        }
        if (liveElapsed === null && Number.isFinite(t.elapsedMs)) {
          liveElapsed = t.elapsedMs;
        }

        return (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onSelect(t.name)}
              className={cn(
                "w-full text-left rounded-md border px-3 py-2 transition-colors",
                active
                  ? "border-indigo-300 bg-indigo-50/60"
                  : t.effectiveStatus === "stale"
                    ? "border-orange-200 bg-orange-50/40 hover:bg-orange-50"
                    : t.effectiveStatus === "stuck"
                      ? "border-yellow-200 bg-yellow-50/40 hover:bg-yellow-50"
                      : t.effectiveStatus === "failed"
                        ? "border-red-200 bg-red-50/40 hover:bg-red-50"
                        : "border-slate-200 bg-white hover:bg-slate-50",
              )}
            >
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-slate-400 w-5">
                  {(STAGE_ORDER[t.name] ?? 99).toString().padStart(2, "0")}
                </span>
                <span className="font-medium">{t.name}</span>
                <StatusPill
                  status={t.effectiveStatus}
                  title={t.staleReason ?? undefined}
                />
                {(t.effectiveStatus === "stale" ||
                  t.effectiveStatus === "stuck") && (
                  <AlertTriangle
                    className={cn(
                      "w-3.5 h-3.5",
                      t.effectiveStatus === "stale"
                        ? "text-orange-600"
                        : "text-yellow-600",
                    )}
                  />
                )}
                {calls > 0 && (
                  <span className="ml-auto text-xs text-slate-500">
                    {calls} call{calls === 1 ? "" : "s"}
                  </span>
                )}
              </div>
              <div className="mt-1 ml-7 text-xs text-slate-500 flex items-center gap-2">
                <Clock className="w-3 h-3" />
                {liveElapsed !== null ? (
                  <span
                    className={
                      isLive ? "text-amber-700 tabular-nums" : "tabular-nums"
                    }
                  >
                    {formatDuration(liveElapsed)}
                    {isLive && " · running"}
                  </span>
                ) : (
                  <span>—</span>
                )}
                {t.lastCallAt && isLive && (
                  <span className="text-slate-400">
                    · last call {formatRelativeTime(now, t.lastCallAt)}
                  </span>
                )}
              </div>
              {webhook && (
                <div className="mt-1 ml-7 text-xs">
                  <span
                    className={cn(
                      "font-medium",
                      webhook.delivered ? "text-green-700" : "text-red-700",
                    )}
                  >
                    {webhook.delivered ? "✓ delivered" : "✗ not delivered"}
                  </span>
                  {webhook.event && (
                    <span className="text-slate-500"> · {webhook.event}</span>
                  )}
                  {webhook.httpStatus != null && (
                    <span className="text-slate-500">
                      {" "}
                      · HTTP {webhook.httpStatus}
                    </span>
                  )}
                  {webhook.durationMs != null && (
                    <span className="text-slate-400">
                      {" "}
                      · {formatDuration(webhook.durationMs)}
                    </span>
                  )}
                  {webhook.url && (
                    <div className="text-slate-400 break-all">{webhook.url}</div>
                  )}
                </div>
              )}
              {t.staleReason && (
                <div
                  className={cn(
                    "mt-1 ml-7 text-xs",
                    t.effectiveStatus === "stale"
                      ? "text-orange-700"
                      : "text-yellow-700",
                  )}
                >
                  {t.staleReason}
                </div>
              )}
              {t.error && (
                <div className="mt-1 ml-7 text-xs text-red-600">
                  {t.error.length > 120
                    ? t.error.slice(0, 120) + "…"
                    : t.error}
                </div>
              )}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

interface WebhookMeta {
  delivered: boolean;
  event: string | null;
  httpStatus: number | null;
  durationMs: number | null;
  url: string | null;
}

/**
 * Parse a task's `metadata` JSON string into a webhook outcome, if it is one.
 * The orchestrator's `recordWebhookOutcome` stamps `{kind:"webhook", event,
 * url, delivered, httpStatus, durationMs}` on BOTH success and failure, so the
 * console can show exactly what happened to the delivery — not just a pill.
 * Returns null for non-webhook tasks or unparseable metadata.
 */
function parseWebhookMeta(metadata: string | null): WebhookMeta | null {
  if (!metadata) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(metadata) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (parsed["kind"] !== "webhook") return null;
  return {
    delivered: parsed["delivered"] === true,
    event: typeof parsed["event"] === "string" ? parsed["event"] : null,
    httpStatus:
      typeof parsed["httpStatus"] === "number" ? parsed["httpStatus"] : null,
    durationMs:
      typeof parsed["durationMs"] === "number" ? parsed["durationMs"] : null,
    url: typeof parsed["url"] === "string" ? parsed["url"] : null,
  };
}

function formatRelativeTime(now: number, iso: string): string {
  const ms = now - new Date(iso).getTime();
  if (ms < 5000) return "just now";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  return `${Math.round(ms / 3_600_000)}h ago`;
}
