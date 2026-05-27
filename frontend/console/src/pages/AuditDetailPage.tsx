import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, Check, ClipboardCopy, Loader2, RefreshCw, RotateCcw } from "lucide-react";
import {
  api,
  type AuditDetail,
  type CallSummary,
} from "../lib/api";
import { StageTimeline } from "../components/StageTimeline";
import { StatusPill } from "../components/StatusPill";
import { ErrorBanner } from "../components/ErrorBanner";
import { CallList } from "../components/CallList";
import { CallDetail } from "../components/CallDetail";
import { StageOutputView, RoadmapView } from "../components/StageOutputView";

export default function AuditDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [audit, setAudit] = useState<AuditDetail | null>(null);
  const [calls, setCalls] = useState<CallSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selectedTask, setSelectedTask] = useState<string | null>(null);
  const [selectedCall, setSelectedCall] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [copied, setCopied] = useState(false);
  const [reanalysing, setReanalysing] = useState(false);

  const reload = async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const [a, c] = await Promise.all([api.getAudit(id), api.listCalls(id)]);
      setAudit(a);
      setCalls(c.calls);
      // Default selection — first task that has output
      if (a.tasks.length > 0 && !selectedTask) {
        setSelectedTask(a.tasks[0]!.name);
      }
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // Auto-poll while audit is running — and for one extra window after it
  // completes so background tasks (competitive-researcher, insights) that
  // finish slightly after the job flips to "complete" get their final status.
  useEffect(() => {
    if (!audit) return;
    const isActive =
      audit.status === "running" || audit.status === "pending";
    const hasRunningTasks = audit.tasks.some(
      (t) => t.effectiveStatus === "running" || t.effectiveStatus === "stuck",
    );
    if (!isActive && !hasRunningTasks) return;
    const handle = setInterval(reload, 5000);
    return () => clearInterval(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audit?.status, audit?.tasks.map((t) => t.effectiveStatus).join(",")]);

  const callsForSelectedTask = useMemo(() => {
    if (!calls || !selectedTask) return [];
    return calls.filter((c) => c.taskName === selectedTask);
  }, [calls, selectedTask]);

  if (loading && !audit) {
    return (
      <div className="flex items-center gap-2 text-slate-500 py-8">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading audit…
      </div>
    );
  }
  if (error) return <ErrorBanner err={error} />;
  if (!audit) return null;

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex items-center gap-3">
        <Link
          to="/"
          className="text-sm text-slate-600 hover:text-slate-900 inline-flex items-center gap-1"
        >
          <ArrowLeft className="w-4 h-4" />
          Back
        </Link>
        <div className="flex-1">
          <h1 className="text-xl font-semibold flex items-center gap-2">
            {(audit.metadata["startUrl"] as string) ?? audit.id}
            <StatusPill status={audit.status} />
          </h1>
          <div className="text-xs text-slate-500 font-mono">
            audit {audit.id} · created {new Date(audit.createdAt).toLocaleString()}
          </div>
        </div>
        {audit.status === "complete" && audit.runId && (
          <button
            type="button"
            disabled={reanalysing}
            onClick={async () => {
              if (!id) return;
              setReanalysing(true);
              try {
                const res = await api.regenerateAudit(id);
                navigate(`/console/audits/${res.auditId}`);
              } catch (err) {
                alert(
                  `Re-analyse failed: ${err instanceof Error ? err.message : String(err)}`,
                );
                setReanalysing(false);
              }
            }}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-sm disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {reanalysing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <RotateCcw className="w-3.5 h-3.5" />
            )}
            Re-analyse
          </button>
        )}
        <button
          type="button"
          onClick={reload}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-sm"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      {audit.error && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          <strong>Audit failed:</strong> {audit.error}
        </div>
      )}

      {/* Roadmap-ready banner — shown at the top so colleagues opening
          a finished audit can jump straight to the deliverable. */}
      {audit.roadmap && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-900 flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <span className="text-emerald-700 font-semibold">
              Roadmap generated.
            </span>
            <span className="text-emerald-700/80">
              {(audit.roadmap.decisionTree?.nodes?.length ?? 0)} test nodes
              ready to review.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <a
              href="#generated-roadmap"
              className="px-3 py-1 rounded bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700"
            >
              Jump to roadmap ↓
            </a>
            <button
              type="button"
              onClick={() => {
                navigator.clipboard.writeText(window.location.href).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
              className="px-3 py-1 rounded border border-emerald-300 bg-white text-emerald-800 text-xs font-medium hover:bg-emerald-50 inline-flex items-center gap-1"
            >
              {copied ? (
                <>
                  <Check className="w-3 h-3" /> Copied
                </>
              ) : (
                <>
                  <ClipboardCopy className="w-3 h-3" /> Copy share link
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {audit.jobIsStale && audit.status !== "complete" && audit.status !== "failed" && (
        <div className="rounded-md border border-orange-200 bg-orange-50 p-3 text-sm text-orange-800">
          <strong>Audit may have crashed.</strong>{" "}
          {audit.heartbeatAgeMs
            ? `Last heartbeat ${Math.round(audit.heartbeatAgeMs / 1000)}s ago`
            : "No heartbeat ever recorded"}
          . The orchestrator should ping every few seconds while running —
          stages still flagged "running" below are zombie rows. Check Datadog
          for the audit's last log line, or just start a new audit.
        </div>
      )}

      <div className="grid grid-cols-12 gap-4">
        {/* Left column: stage timeline */}
        <aside className="col-span-12 lg:col-span-3">
          <h2 className="text-sm font-semibold text-slate-700 mb-2">Stages</h2>
          <StageTimeline
            tasks={audit.tasks}
            callsByTask={audit.callsByTask}
            selectedTask={selectedTask}
            onSelect={(name) => {
              setSelectedTask(name);
              setSelectedCall(null);
            }}
          />
        </aside>

        {/* Middle column: stage output */}
        <section className="col-span-12 lg:col-span-5 rounded-md border border-slate-200 bg-white p-4 min-h-[300px]">
          <div className="flex items-baseline justify-between mb-3">
            <h2 className="font-semibold">
              {selectedTask ?? "Pick a stage"}
            </h2>
            {selectedTask && (
              <span className="text-xs text-slate-500">
                {audit.callsByTask[selectedTask] ?? 0} call(s)
              </span>
            )}
          </div>
          {selectedTask ? (
            <StageOutputView stageName={selectedTask} audit={audit} />
          ) : (
            <p className="text-sm text-slate-500">
              Select a pipeline stage on the left to inspect its output and
              underlying LLM calls.
            </p>
          )}
        </section>

        {/* Right column: LLM calls for the selected stage */}
        <section className="col-span-12 lg:col-span-4 space-y-3">
          <h2 className="text-sm font-semibold text-slate-700">LLM calls</h2>
          <CallList
            calls={callsForSelectedTask}
            selectedId={selectedCall}
            onSelect={setSelectedCall}
          />
          {selectedCall && (
            <div className="rounded-md border border-slate-200 bg-white p-3">
              <CallDetail callId={selectedCall} />
            </div>
          )}
        </section>
      </div>

      {/* Full-width "Generated Roadmap" section — always shown at the
          bottom once the roadmap child job completes. This is what
          colleagues actually want to see; the timeline + LLM call
          inspector above are operator tooling. */}
      {audit.roadmap && (
        <section
          id="generated-roadmap"
          className="rounded-md border border-slate-200 bg-white p-6 mt-4 scroll-mt-4"
        >
          <div className="flex items-baseline justify-between mb-4 gap-3 flex-wrap">
            <h2 className="text-lg font-semibold text-slate-800">
              Generated Roadmap
            </h2>
            <span className="text-xs text-slate-500">
              Share this page with your colleagues — the URL contains the
              audit id and renders the full tree.
            </span>
          </div>
          <RoadmapView audit={audit} />
        </section>
      )}
    </div>
  );
}
