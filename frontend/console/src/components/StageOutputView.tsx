import type { AuditDetail } from "../lib/api";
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
    return (
      <div>
        <p className="text-sm text-slate-600 mb-3">
          Captured pages and per-section screenshots from the crawl.
        </p>
        <ScreenshotGrid auditId={audit.id} />
      </div>
    );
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
    return (
      <div className="text-sm text-slate-600">
        Per-page observations are captured as LLM calls (see right panel).
        Pick a call to inspect the structured observation for that page.
      </div>
    );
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
