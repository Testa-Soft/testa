import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import {
  api,
  type AuditDetail,
  type CallSummary,
  type RoadmapNode,
  type RoadmapBranch,
} from "../lib/api";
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
    return <DecisionTreeView audit={audit} result={result} />;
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

function DecisionTreeView({
  audit,
  result,
}: {
  audit: AuditDetail;
  result: Record<string, unknown>;
}) {
  // The decision tree lives on the child roadmap job, not the audit row.
  // We inline it server-side as audit.roadmap. Fall back to the audit row
  // for legacy data and to raw JSON as a last resort.
  const roadmap = audit.roadmap;
  const fallbackTree =
    !roadmap &&
    (result["decisionTree"] ?? result["roadmapResult"]);

  if (!roadmap && !fallbackTree) {
    return (
      <Empty msg="No roadmap generated yet for this audit. Once the roadmap child job completes, the full decision tree will render here." />
    );
  }

  if (!roadmap && fallbackTree) {
    return (
      <Section title="Decision tree (raw legacy fallback)">
        <div className="font-mono text-xs">
          <JsonView value={fallbackTree} />
        </div>
      </Section>
    );
  }

  return <RoadmapView audit={audit} />;
}

/**
 * Standalone, full-width renderer for a completed roadmap. Used in two
 * places: the per-stage view (DecisionTreeView, narrow column) and the
 * AuditDetailPage's "Generated Roadmap" section at the bottom (full
 * width). Renders nothing when audit.roadmap is null so the section
 * can be safely included whether or not the roadmap has landed yet.
 */
export function RoadmapView({ audit }: { audit: AuditDetail }) {
  const roadmap = audit.roadmap;
  if (!roadmap) return null;

  const nodes = roadmap.decisionTree?.nodes ?? [];
  const rootId = roadmap.decisionTree?.rootNodeId;
  const variations = roadmap.variations ?? [];
  // Index variations by testSlug so each node can pull both its variation
  // image and the sectionSlug it's modifying. sectionSlug is the
  // engineering deliverable — it's the semantic identifier of the funnel
  // surface that needs to change ("checkout-cta", "quiz-question-7").
  const variationByTestSlug: Record<
    string,
    { url?: string; sectionSlug?: string }
  > = {};
  for (const v of variations) {
    if (!v.testSlug) continue;
    variationByTestSlug[v.testSlug] = {
      url: v.variationUrl,
      sectionSlug: v.sectionSlug,
    };
  }

  return (
    <div className="space-y-6">
      {/* Header — summary + impact pills */}
      <div className="rounded-xl border border-slate-200 bg-gradient-to-br from-slate-50 to-white p-6 space-y-4">
        {roadmap.summary && (
          <div>
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">
              Executive Summary
            </div>
            <p className="text-base text-slate-700 leading-relaxed whitespace-pre-wrap">
              {roadmap.summary}
            </p>
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-1">
          {roadmap.totalRevenueImpact && (
            <span className="text-sm px-3 py-1.5 rounded-full bg-emerald-100 text-emerald-800 font-medium">
              💰 {roadmap.totalRevenueImpact}
            </span>
          )}
          {roadmap.rpvImprovement && (
            <span className="text-sm px-3 py-1.5 rounded-full bg-indigo-100 text-indigo-800 font-medium">
              📊 RPV: {roadmap.rpvImprovement}
            </span>
          )}
          <span className="text-sm px-3 py-1.5 rounded-full bg-slate-200 text-slate-700 font-medium">
            {nodes.length} tests · {variations.length} mockups
          </span>
          {audit.roadmapJobId && (
            <span className="text-xs px-2.5 py-1.5 rounded-full bg-slate-100 text-slate-500 font-mono self-center">
              {audit.roadmapJobId.slice(0, 10)}…
            </span>
          )}
        </div>
      </div>

      {/* Nodes */}
      <ol className="space-y-5">
        {nodes.map((node, idx) => {
          const matched = variationByTestSlug[slugify(node.name)];
          return (
            <RoadmapNodeCard
              key={node.id ?? idx}
              node={node}
              index={idx}
              isRoot={node.id === rootId}
              variationUrl={node.variationUrl ?? matched?.url}
              sectionSlug={matched?.sectionSlug}
            />
          );
        })}
      </ol>
    </div>
  );
}

function RoadmapNodeCard({
  node,
  index,
  isRoot,
  variationUrl,
  sectionSlug,
}: {
  node: RoadmapNode;
  index: number;
  isRoot: boolean;
  variationUrl: string | undefined;
  sectionSlug: string | undefined;
}) {
  const [open, setOpen] = useState<"win" | "loss" | "inconclusive" | null>(
    null,
  );
  return (
    <li className="rounded-xl border border-slate-200 bg-white overflow-hidden shadow-sm hover:shadow-md transition-shadow">
      {/* Index strip on the left (visual rhythm down the page) */}
      <div className="flex">
        <div className="shrink-0 w-14 bg-gradient-to-b from-slate-50 to-slate-100 border-r border-slate-200 flex flex-col items-center pt-5 gap-2">
          <span className="text-2xl font-bold font-mono text-slate-400 leading-none">
            {String(index + 1).padStart(2, "0")}
          </span>
          {isRoot && (
            <span className="text-[9px] px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 font-bold uppercase tracking-wider">
              Root
            </span>
          )}
        </div>

        <div className="flex-1 min-w-0">
          <div className="p-5 space-y-4">
            {/* Title + variation thumbnail */}
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <h3 className="text-lg font-semibold text-slate-900 leading-tight">
                  {node.name}
                </h3>
                <div className="flex items-center gap-2 flex-wrap mt-2">
                  {typeof node.impactScore === "number" && (
                    <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 font-semibold border border-emerald-200">
                      Impact {node.impactScore}/10
                    </span>
                  )}
                  {sectionSlug && (
                    <span className="text-xs px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 font-medium border border-sky-200 inline-flex items-center gap-1">
                      <span className="text-sky-400">⌖</span>
                      <code className="font-mono">{sectionSlug}</code>
                    </span>
                  )}
                </div>
              </div>
              {variationUrl && (
                <a
                  href={variationUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="shrink-0 group"
                  title="Open variation mockup in new tab"
                >
                  <img
                    src={variationUrl}
                    alt={`Variation mockup for ${node.name}`}
                    className="w-32 h-20 object-cover rounded-lg border-2 border-slate-200 group-hover:border-indigo-400 transition"
                  />
                  <div className="text-[10px] text-slate-400 text-center mt-1 group-hover:text-indigo-500">
                    mockup ↗
                  </div>
                </a>
              )}
            </div>

            {/* Hypothesis — the headline claim */}
            {node.hypothesis && (
              <div className="rounded-lg bg-indigo-50/50 border-l-4 border-indigo-300 p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-indigo-700 mb-1">
                  Hypothesis
                </div>
                <p className="text-[15px] text-slate-800 leading-snug">
                  {node.hypothesis}
                </p>
              </div>
            )}

            {/* Rationale — the supporting why */}
            {node.rationale && (
              <div>
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1">
                  Why this test
                </div>
                <p className="text-sm text-slate-600 leading-relaxed">
                  {node.rationale}
                </p>
              </div>
            )}

            {/* Estimates row */}
            {(node.estimatedConversionUplift || node.estimatedRevenueImpact) && (
              <div className="flex flex-wrap gap-x-6 gap-y-1 text-xs border-t border-slate-100 pt-3">
                {node.estimatedConversionUplift && (
                  <span>
                    <span className="text-slate-400 uppercase tracking-wide text-[10px] font-semibold">
                      CR uplift
                    </span>
                    <span className="text-slate-700 font-semibold ml-1.5">
                      {node.estimatedConversionUplift}
                    </span>
                  </span>
                )}
                {node.estimatedRevenueImpact && (
                  <span>
                    <span className="text-slate-400 uppercase tracking-wide text-[10px] font-semibold">
                      Revenue
                    </span>
                    <span className="text-slate-700 font-semibold ml-1.5">
                      {node.estimatedRevenueImpact}
                    </span>
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Branches — what happens after the test resolves */}
          {node.branches && (
            <div className="border-t border-slate-200">
              <div className="px-5 py-2 text-[11px] font-semibold uppercase tracking-wider text-slate-500 bg-slate-50">
                Follow-up by outcome
              </div>
              <div className="grid grid-cols-3 divide-x divide-slate-200 border-t border-slate-200">
                <BranchTab
                  label="If win"
                  emoji="✓"
                  active={open === "win"}
                  accent="emerald"
                  onClick={() => setOpen(open === "win" ? null : "win")}
                />
                <BranchTab
                  label="If loss"
                  emoji="✗"
                  active={open === "loss"}
                  accent="rose"
                  onClick={() => setOpen(open === "loss" ? null : "loss")}
                />
                <BranchTab
                  label="If inconclusive"
                  emoji="≈"
                  active={open === "inconclusive"}
                  accent="amber"
                  onClick={() =>
                    setOpen(open === "inconclusive" ? null : "inconclusive")
                  }
                />
              </div>
              {open && node.branches[open] && (
                <div
                  className={`p-5 border-t-2 ${
                    open === "win"
                      ? "border-emerald-300 bg-emerald-50/30"
                      : open === "loss"
                        ? "border-rose-300 bg-rose-50/30"
                        : "border-amber-300 bg-amber-50/30"
                  }`}
                >
                  <BranchView branch={node.branches[open]!} accent={open} />
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

function BranchTab({
  label,
  emoji,
  active,
  accent,
  onClick,
}: {
  label: string;
  emoji: string;
  active: boolean;
  accent: "emerald" | "rose" | "amber";
  onClick: () => void;
}) {
  const accentStyles =
    accent === "emerald"
      ? {
          active: "bg-emerald-50 text-emerald-800 border-emerald-400",
          dot: "bg-emerald-500",
        }
      : accent === "rose"
        ? {
            active: "bg-rose-50 text-rose-800 border-rose-400",
            dot: "bg-rose-500",
          }
        : {
            active: "bg-amber-50 text-amber-800 border-amber-400",
            dot: "bg-amber-500",
          };
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center justify-center gap-2 text-sm font-semibold py-3 px-3 transition border-b-2 ${
        active
          ? accentStyles.active
          : "text-slate-600 border-transparent bg-white hover:bg-slate-50"
      }`}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${accentStyles.dot}`} />
      <span>{emoji}</span>
      <span>{label}</span>
    </button>
  );
}

function BranchView({
  branch,
  accent,
}: {
  branch: RoadmapBranch;
  accent: "win" | "loss" | "inconclusive";
}) {
  const accentBorderClass =
    accent === "win"
      ? "border-emerald-300"
      : accent === "loss"
        ? "border-rose-300"
        : "border-amber-300";
  return (
    <div className="space-y-5 text-sm">
      {branch.analysis?.summary && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
            What happened
          </div>
          <p className="text-[14px] text-slate-700 leading-relaxed whitespace-pre-wrap">
            {branch.analysis.summary}
          </p>
        </div>
      )}
      {branch.analysis?.insights && branch.analysis.insights.length > 0 && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
            Insights
          </div>
          <ul className="space-y-3">
            {branch.analysis.insights.map((ins, i) => (
              <li
                key={i}
                className={`border-l-4 ${accentBorderClass} bg-white rounded-r-md pl-4 pr-3 py-2 shadow-sm`}
              >
                {ins.title && (
                  <div className="text-sm font-semibold text-slate-800 mb-0.5">
                    {ins.title}
                  </div>
                )}
                {ins.body && (
                  <p className="text-[13px] text-slate-600 leading-relaxed">
                    {ins.body}
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {branch.analysis?.conclusion && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5">
            Takeaway
          </div>
          <p className="text-[14px] text-slate-700 leading-relaxed whitespace-pre-wrap italic">
            {branch.analysis.conclusion}
          </p>
        </div>
      )}
      {branch.recommendation && (
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-1.5 flex items-center gap-1.5">
            <span>📣</span> How to amplify across channels
          </div>
          <RecommendationBlock text={branch.recommendation} />
        </div>
      )}
      {branch.nextTest && (
        <div className="rounded-lg border-2 border-dashed border-slate-300 bg-white p-4 space-y-2">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
            <span>→</span> Next test to run
          </div>
          {branch.nextTest.testIdea && (
            <div className="text-base font-semibold text-slate-900 leading-tight">
              {branch.nextTest.testIdea}
            </div>
          )}
          {branch.nextTest.hypothesis && (
            <p className="text-sm text-slate-700 leading-relaxed">
              {branch.nextTest.hypothesis}
            </p>
          )}
          {branch.nextTest.rationale && (
            <p className="text-[13px] text-slate-500 leading-relaxed">
              {branch.nextTest.rationale}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * Render the multi-channel recommendation block. The model emits POC-style
 * prose with `1. Section Header` lines and `**Tactic Name:**` bold spans
 * inside paragraphs. We do tiny manual rendering — full markdown lib isn't
 * worth adding for one field — splitting on numbered headers and
 * highlighting the bold tactic intros.
 */
function RecommendationBlock({ text }: { text: string }) {
  const blocks = text
    .split(/\n(?=\d+\.\s+\w)/)
    .map((b) => b.trim())
    .filter(Boolean);
  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-white p-4">
      {blocks.map((block, i) => {
        const headerMatch = block.match(/^(\d+\.)\s+(.+?)(?:\n|$)/);
        const header = headerMatch ? headerMatch[2]!.trim() : null;
        const body = headerMatch
          ? block.slice(headerMatch[0]!.length).trim()
          : block;
        return (
          <div key={i}>
            {header && (
              <div className="text-sm font-bold text-slate-800 mb-1.5 flex items-center gap-2">
                <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-indigo-100 text-indigo-700 text-[11px] font-bold">
                  {i + 1}
                </span>
                {header}
              </div>
            )}
            <div className="text-[13px] text-slate-700 leading-relaxed space-y-1.5 pl-7">
              {renderRecommendationBody(body)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Inside each numbered section, the model emits paragraphs of the form
 * `**Tactic Name:** body sentences.` We split on those bolded intros and
 * highlight the tactic names. Anything that isn't a bolded tactic stays
 * as a plain paragraph.
 */
function renderRecommendationBody(text: string): React.ReactNode {
  const tacticPattern = /\*\*([^*]+):\*\*/g;
  const parts = text.split(/\n+/).filter((p) => p.trim().length > 0);
  return parts.map((para, idx) => {
    const segments: React.ReactNode[] = [];
    let lastIdx = 0;
    let match: RegExpExecArray | null;
    tacticPattern.lastIndex = 0;
    while ((match = tacticPattern.exec(para)) !== null) {
      if (match.index > lastIdx) {
        segments.push(para.slice(lastIdx, match.index));
      }
      segments.push(
        <span
          key={`${idx}-${match.index}`}
          className="font-semibold text-slate-900"
        >
          {match[1]}:
        </span>,
      );
      lastIdx = match.index + match[0].length;
    }
    if (lastIdx < para.length) segments.push(para.slice(lastIdx));
    return (
      <p key={idx}>{segments.length > 0 ? segments : para}</p>
    );
  });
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
