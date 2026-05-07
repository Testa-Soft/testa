import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { api, type AuditDetail, type CallSummary } from "../lib/api";
import { ScreenshotGrid } from "./ScreenshotGrid";
import { JsonView } from "./JsonView";

/**
 * Stage-specific output rendering. Each stage has a structured shape we know
 * how to display nicely; everything else falls back to the JSON tree view.
 *
 * Outputs come from the audit's final result blob (job.result) — the
 * orchestrator merges per-stage analysis fields onto the analysis row. For
 * stages that don't surface a final-shape field, we point colleagues at
 * the call list instead (which has every LLM I/O captured).
 */
export function StageOutputView({
  stageName,
  audit,
}: {
  stageName: string;
  audit: AuditDetail;
}) {
  if (stageName === "crawl" || stageName === "manifest") {
    return <CrawlView audit={audit} />;
  }

  const result = (audit.result ?? {}) as Record<string, unknown>;

  if (stageName === "test-synthesizer") {
    return <SynthesisView result={result} />;
  }
  if (stageName === "insights-aggregator") {
    return <InsightsView result={result} />;
  }
  if (stageName === "competitive-researcher") {
    return <CompetitiveView result={result} />;
  }
  if (stageName === "decision-tree") {
    return <DecisionTreeView result={result} />;
  }
  if (stageName === "visual-analysis") {
    return <VisualAnalysisView audit={audit} />;
  }
  if (stageName === "classification") {
    return <ClassificationView audit={audit} />;
  }
  return (
    <div className="text-sm text-slate-500">
      No structured renderer for <code>{stageName}</code> yet — inspect the
      raw LLM calls on the right.
    </div>
  );
}

function SynthesisView({ result }: { result: Record<string, unknown> }) {
  const overall = result["overallAssessment"] as string | undefined;
  const testIdeas = result["testIdeas"] as
    | { name?: string; hypothesis?: string; impact?: string; effort?: string; rationale?: string }[]
    | undefined;
  if (!overall && !testIdeas) {
    return <Empty msg="Synthesis output not yet on the audit row." />;
  }
  return (
    <div className="space-y-4">
      {overall && (
        <Section title="Overall assessment">
          <div className="prose prose-sm max-w-none whitespace-pre-wrap">
            {overall}
          </div>
        </Section>
      )}
      {testIdeas && testIdeas.length > 0 && (
        <Section title={`Test ideas (${testIdeas.length})`}>
          <ul className="space-y-2">
            {testIdeas.map((t, i) => (
              <li key={i} className="rounded border border-slate-200 p-3">
                <div className="flex items-start gap-2">
                  <span className="font-medium">{t.name}</span>
                  {t.impact && (
                    <span className="text-xs px-1.5 rounded bg-emerald-100 text-emerald-700">
                      impact: {t.impact}
                    </span>
                  )}
                  {t.effort && (
                    <span className="text-xs px-1.5 rounded bg-amber-100 text-amber-700">
                      effort: {t.effort}
                    </span>
                  )}
                </div>
                {t.hypothesis && (
                  <div className="text-sm text-slate-700 mt-1">
                    <strong>Hypothesis:</strong> {t.hypothesis}
                  </div>
                )}
                {t.rationale && (
                  <div className="text-sm text-slate-600 mt-1">
                    {t.rationale}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Section>
      )}
    </div>
  );
}

function InsightsView({ result }: { result: Record<string, unknown> }) {
  const insights = result["insights"] as Record<string, unknown> | undefined;
  if (!insights) {
    return <Empty msg="Insights output not yet on the audit row." />;
  }
  const heuristic = insights["heuristicAnalysis"] as Record<string, unknown> | undefined;
  return (
    <div className="space-y-4">
      {heuristic && (
        <Section title="Heuristic scores">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {(["usability", "clarity", "friction", "trust", "style"] as const).map(
              (k) => {
                const score = heuristic[`${k}Score`] as number | undefined;
                const text = heuristic[k] as string | undefined;
                return (
                  <div
                    key={k}
                    className="rounded-md border border-slate-200 p-2"
                  >
                    <div className="text-xs uppercase tracking-wide text-slate-500">
                      {k}
                    </div>
                    <div className="text-2xl font-semibold">
                      {score ?? "—"}
                    </div>
                    {text && (
                      <div className="text-xs text-slate-600 mt-1 line-clamp-3">
                        {text}
                      </div>
                    )}
                  </div>
                );
              },
            )}
          </div>
        </Section>
      )}
      {(["designSystemInsights", "copywritingInsights", "businessModelAnalysis"] as const).map(
        (k) => {
          const v = insights[k] as string | undefined;
          if (!v) return null;
          return (
            <Section key={k} title={camelToTitle(k)}>
              <div className="prose prose-sm max-w-none whitespace-pre-wrap">
                {v}
              </div>
            </Section>
          );
        },
      )}
    </div>
  );
}

function CompetitiveView({ result }: { result: Record<string, unknown> }) {
  const competitive = result["competitive"] as Record<string, unknown> | undefined;
  const positioning = competitive?.["competitivePositioning"] ?? competitive;
  if (!competitive) {
    return <Empty msg="Competitive output not yet on the audit row." />;
  }
  if (typeof positioning === "string") {
    return (
      <Section title="Competitive positioning">
        <div className="prose prose-sm max-w-none whitespace-pre-wrap">
          {positioning}
        </div>
      </Section>
    );
  }
  return (
    <Section title="Competitive">
      <div className="font-mono text-xs">
        <JsonView value={competitive} />
      </div>
    </Section>
  );
}

function DecisionTreeView({ result }: { result: Record<string, unknown> }) {
  const tree = result["decisionTree"] ?? result["roadmapResult"];
  if (!tree) {
    return <Empty msg="Decision tree output isn't on the audit row (it lands on the roadmap job)." />;
  }
  return (
    <Section title="Decision tree (raw)">
      <div className="font-mono text-xs">
        <JsonView value={tree} />
      </div>
    </Section>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <h3 className="text-sm font-semibold text-slate-700 mb-2">{title}</h3>
      {children}
    </div>
  );
}

function Empty({ msg }: { msg: string }) {
  return <div className="text-sm text-slate-500 py-4">{msg}</div>;
}

function camelToTitle(s: string): string {
  return s
    .replace(/([A-Z])/g, " $1")
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * Live page-by-page grid rendered while the crawl is still running.
 * Pulls thumbnails from the server's directory scan rather than the (yet
 * unwritten) manifest. Lightbox-on-click matches the post-crawl grid so
 * colleagues get the same interaction during and after.
 */
function LivePagesGrid({
  pages,
}: {
  pages: AuditDetail["liveCrawl"] extends infer L
    ? L extends { pages: infer P }
      ? P
      : never
    : never;
}) {
  const [lightbox, setLightbox] = useState<string | null>(null);
  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3">
        {pages.map((p) => (
          <button
            key={p.slug}
            type="button"
            onClick={() => setLightbox(p.fullScreenshotUrl)}
            className="rounded-md border border-slate-200 bg-white overflow-hidden text-left hover:border-indigo-300 transition-colors"
            title={`${p.slug} · ${new Date(p.capturedAt).toLocaleTimeString()}`}
          >
            <img
              src={p.fullScreenshotUrl}
              alt={p.slug}
              className="w-full h-32 object-cover object-top"
              loading="lazy"
            />
            <div className="px-2 py-1 text-xs">
              <div className="text-slate-700 truncate">{p.slug}</div>
              <div className="text-slate-400 flex justify-between">
                <span>{new Date(p.capturedAt).toLocaleTimeString()}</span>
                {p.sectionCount > 0 && (
                  <span>
                    {p.sectionCount} section{p.sectionCount === 1 ? "" : "s"}
                  </span>
                )}
              </div>
            </div>
          </button>
        ))}
      </div>
      {lightbox && (
        <div
          className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-6"
          onClick={() => setLightbox(null)}
        >
          <img
            src={lightbox}
            alt="screenshot"
            className="max-w-full max-h-full object-contain"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
}

/**
 * Crawl stage view. The manifest is only written when the crawl finishes,
 * so during the run we lean on the server's `liveCrawl` field (which counts
 * full.jpg files on disk) to give colleagues a sense of progress.
 */
function CrawlView({ audit }: { audit: AuditDetail }) {
  const crawlTask = audit.tasks.find((t) => t.name === "crawl");
  const isCrawlRunning =
    crawlTask?.effectiveStatus === "running" ||
    crawlTask?.effectiveStatus === "stuck";
  const live = audit.liveCrawl;
  const manifest = audit.manifestSummary;

  if (!manifest && isCrawlRunning) {
    return (
      <div className="space-y-3">
        <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
          <div className="font-medium text-amber-900">Crawl in progress</div>
          <div className="text-amber-800 mt-1">
            {live && live.pagesCaptured > 0
              ? `${live.pagesCaptured} page${live.pagesCaptured === 1 ? "" : "s"} captured so far${
                  live.latestPageAt
                    ? ` · latest at ${new Date(live.latestPageAt).toLocaleTimeString()}`
                    : ""
                }`
              : "Playwright is booting and visiting the start URL — pages will appear below as they're captured."}
          </div>
        </div>
        {live && live.pages.length > 0 && <LivePagesGrid pages={live.pages} />}
        {(!live || live.pages.length === 0) && (
          <p className="text-xs text-slate-500">
            Screenshots will appear here in real time as Playwright visits each page.
          </p>
        )}
      </div>
    );
  }

  if (!manifest) {
    return <Empty msg="No manifest written yet — crawl may have failed before completing. Check the crawl stage's error if any." />;
  }

  return (
    <div>
      <p className="text-sm text-slate-600 mb-3">
        {manifest.pageCount} page{manifest.pageCount === 1 ? "" : "s"} captured.
        Click any thumbnail to enlarge.
      </p>
      <ScreenshotGrid auditId={audit.id} />
    </div>
  );
}

/**
 * Hook: load every captured call for the audit then narrow to ones tagged
 * with the given task name. Used by the visual-analysis and classification
 * stage views so colleagues can see the per-page output inline rather than
 * having to click through each call individually on the right pane.
 */
function useCallsForTask(auditId: string, taskName: string) {
  const [calls, setCalls] = useState<CallSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let cancelled = false;
    api
      .listCalls(auditId)
      .then((r) => {
        if (cancelled) return;
        setCalls(r.calls.filter((c) => c.taskName === taskName));
      })
      .catch((e) => !cancelled && setError(e));
    return () => {
      cancelled = true;
    };
  }, [auditId, taskName]);
  return { calls, error };
}

interface PageObservation {
  pageUrl?: string;
  pageTitle?: string;
  pageType?: string;
  summary?: string;
  issues?: string[];
  opportunities?: string[];
  heuristicNotes?: {
    usability?: string;
    clarity?: string;
    friction?: string;
    trust?: string;
    style?: string;
  };
  keyElements?: string[];
}

/**
 * Best-effort extraction of per-page observations from a captured Claude
 * or Gemini call. The visual-analyst pipeline ships either a single
 * `pageObservations: [...]` array (batched orchestrator path) or a single
 * observation object per call (per-page path). We handle both.
 */
function extractObservations(callOutput: unknown): PageObservation[] {
  if (!callOutput || typeof callOutput !== "object") return [];
  const obj = callOutput as Record<string, unknown>;

  // Anthropic-shaped: text content is a JSON-stringified observation.
  if (Array.isArray(obj["content"])) {
    for (const block of obj["content"] as unknown[]) {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: string }).type === "text"
      ) {
        try {
          const parsed = JSON.parse((block as { text: string }).text) as unknown;
          return extractObservations(parsed);
        } catch {
          // not JSON — give up on this block
        }
      }
    }
  }

  // Direct: pageObservations[] from batch shape.
  if (Array.isArray(obj["pageObservations"])) {
    return obj["pageObservations"] as PageObservation[];
  }

  // Single page object — has at least one of the marker fields.
  if (
    typeof obj["pageUrl"] === "string" ||
    typeof obj["pageTitle"] === "string" ||
    Array.isArray(obj["issues"])
  ) {
    return [obj as PageObservation];
  }

  return [];
}

function VisualAnalysisView({ audit }: { audit: AuditDetail }) {
  const { calls, error } = useCallsForTask(audit.id, "visual-analysis");

  if (error) {
    return (
      <Empty msg="Couldn't load visual-analysis calls — check the network tab." />
    );
  }
  if (!calls) {
    return (
      <div className="flex items-center gap-2 text-slate-500 py-4 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading per-page observations…
      </div>
    );
  }
  if (calls.length === 0) {
    return (
      <Empty msg="No visual-analysis calls captured yet. The stage may still be running." />
    );
  }

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-500">
        {calls.length} captured call{calls.length === 1 ? "" : "s"} · click any
        card for the full call I/O on the right.
      </p>
      <div className="space-y-3">
        {calls.map((c) => (
          <ObservationCard key={c.id} callId={c.id} />
        ))}
      </div>
    </div>
  );
}

function ObservationCard({ callId }: { callId: string }) {
  const [obs, setObs] = useState<PageObservation[] | null>(null);
  const [meta, setMeta] = useState<{
    durationMs: number;
    tokens: string;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .getCall(callId)
      .then((r) => {
        if (cancelled) return;
        let parsed: unknown = null;
        try {
          parsed = r.output ? JSON.parse(r.output) : null;
        } catch {
          parsed = r.output;
        }
        setObs(extractObservations(parsed));
        setMeta({
          durationMs: r.durationMs,
          tokens:
            r.inputTokens != null
              ? `${r.inputTokens} in / ${r.outputTokens ?? "?"} out`
              : "—",
          error: r.error,
        });
      })
      .catch(() => {
        if (!cancelled) setObs([]);
      });
    return () => {
      cancelled = true;
    };
  }, [callId]);

  if (obs === null) {
    return (
      <div className="rounded-md border border-slate-200 bg-white p-3 text-xs text-slate-500">
        loading…
      </div>
    );
  }

  if (meta?.error) {
    return (
      <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm">
        <div className="font-medium text-red-800">Call failed</div>
        <div className="text-red-700 text-xs mt-1">{meta.error}</div>
      </div>
    );
  }

  if (obs.length === 0) {
    return (
      <div className="rounded-md border border-slate-200 bg-white p-3 text-xs text-slate-500">
        Output didn't match the visual-analysis schema. Open the call on the
        right to see the raw JSON.
      </div>
    );
  }

  return (
    <div className="rounded-md border border-slate-200 bg-white p-3 space-y-3">
      {meta && (
        <div className="text-xs text-slate-500 flex gap-3">
          <span>{(meta.durationMs / 1000).toFixed(1)}s</span>
          <span>{meta.tokens}</span>
        </div>
      )}
      {obs.map((o, i) => (
        <div
          key={`${i}-${o.pageUrl ?? ""}`}
          className="border-t border-slate-100 first:border-t-0 first:pt-0 pt-3"
        >
          <div className="flex items-baseline gap-2">
            <span className="font-medium text-slate-900 truncate">
              {o.pageTitle ?? o.pageUrl ?? `Page ${i + 1}`}
            </span>
            {o.pageType && (
              <span className="text-xs px-1.5 rounded bg-slate-100 text-slate-700">
                {o.pageType}
              </span>
            )}
          </div>
          {o.pageUrl && (
            <div className="text-xs text-slate-500 truncate">{o.pageUrl}</div>
          )}
          {o.summary && (
            <p className="text-sm text-slate-700 mt-2">{o.summary}</p>
          )}
          {o.issues && o.issues.length > 0 && (
            <Bullets label="Issues" items={o.issues} tone="red" />
          )}
          {o.opportunities && o.opportunities.length > 0 && (
            <Bullets
              label="Opportunities"
              items={o.opportunities}
              tone="emerald"
            />
          )}
          {o.heuristicNotes &&
            Object.entries(o.heuristicNotes).filter(([, v]) => v).length >
              0 && (
              <div className="mt-2 grid grid-cols-2 md:grid-cols-5 gap-1 text-xs">
                {Object.entries(o.heuristicNotes)
                  .filter(([, v]) => v)
                  .map(([k, v]) => (
                    <div
                      key={k}
                      className="rounded border border-slate-200 px-2 py-1"
                    >
                      <div className="text-[10px] uppercase tracking-wide text-slate-500">
                        {k}
                      </div>
                      <div className="text-slate-700">{v}</div>
                    </div>
                  ))}
              </div>
            )}
          {o.keyElements && o.keyElements.length > 0 && (
            <Bullets label="Key elements" items={o.keyElements} tone="slate" />
          )}
        </div>
      ))}
    </div>
  );
}

function Bullets({
  label,
  items,
  tone,
}: {
  label: string;
  items: string[];
  tone: "red" | "emerald" | "slate";
}) {
  const dotColor = {
    red: "bg-red-500",
    emerald: "bg-emerald-500",
    slate: "bg-slate-400",
  }[tone];
  return (
    <div className="mt-2">
      <div className="text-xs uppercase tracking-wide text-slate-500 mb-1">
        {label}
      </div>
      <ul className="space-y-0.5 text-sm text-slate-700">
        {items.map((it, i) => (
          <li key={i} className="flex items-start gap-2">
            <span
              className={`mt-1.5 w-1.5 h-1.5 rounded-full ${dotColor} flex-shrink-0`}
            />
            <span>{it}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ClassificationView({ audit }: { audit: AuditDetail }) {
  // Classification output isn't on the audit row — it's per-page metadata.
  // Surface what's known from the manifest (page count) and the call list.
  const { calls, error } = useCallsForTask(audit.id, "classification");
  if (error) return <Empty msg="Couldn't load classification calls." />;
  if (!calls) {
    return (
      <div className="flex items-center gap-2 text-slate-500 py-4 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading classifications…
      </div>
    );
  }
  if (calls.length === 0) {
    return (
      <Empty msg="No classification LLM calls — page categorization may be running heuristically (no LLM)." />
    );
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-slate-600">
        {calls.length} classification call{calls.length === 1 ? "" : "s"}.
        Click any call on the right to see the assigned page type and
        reasoning.
      </p>
      <ul className="space-y-1 text-sm">
        {calls.map((c) => (
          <li
            key={c.id}
            className="flex items-center gap-2 px-2 py-1 rounded border border-slate-200"
          >
            <span className="font-mono text-xs text-slate-500">
              {(c.durationMs / 1000).toFixed(1)}s
            </span>
            <span className="text-slate-700 truncate">
              {c.op}
              {c.taskName ? ` · ${c.taskName}` : ""}
            </span>
            <span
              className={
                c.outcome === "ok"
                  ? "ml-auto text-xs text-emerald-700"
                  : "ml-auto text-xs text-red-700"
              }
            >
              {c.outcome}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
