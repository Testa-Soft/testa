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

function durationMs(t: AuditTask): number | null {
  if (!t.started_at || !t.completed_at) return null;
  return new Date(t.completed_at).getTime() - new Date(t.started_at).getTime();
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
  const sorted = [...tasks].sort((a, b) => {
    const ao = STAGE_ORDER[a.name] ?? 99;
    const bo = STAGE_ORDER[b.name] ?? 99;
    if (ao !== bo) return ao - bo;
    return a.name.localeCompare(b.name);
  });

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
        const d = durationMs(t);
        const calls = callsByTask[t.name] ?? 0;
        const active = selectedTask === t.name;
        return (
          <li key={t.id}>
            <button
              type="button"
              onClick={() => onSelect(t.name)}
              className={cn(
                "w-full text-left rounded-md border px-3 py-2 transition-colors",
                active
                  ? "border-indigo-300 bg-indigo-50/60"
                  : "border-slate-200 bg-white hover:bg-slate-50",
              )}
            >
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs text-slate-500 w-5">
                  {(STAGE_ORDER[t.name] ?? 99).toString().padStart(2, "0")}
                </span>
                <span className="font-medium">{t.name}</span>
                <StatusPill status={t.status} />
                {calls > 0 && (
                  <span className="ml-auto text-xs text-slate-500">
                    {calls} call{calls === 1 ? "" : "s"}
                  </span>
                )}
              </div>
              <div className="mt-1 ml-7 text-xs text-slate-500">
                {d !== null
                  ? `${(d / 1000).toFixed(1)}s`
                  : t.status === "running"
                    ? "running…"
                    : "—"}
                {t.error && (
                  <span className="ml-2 text-red-600 truncate">
                    {t.error.slice(0, 80)}
                  </span>
                )}
              </div>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
