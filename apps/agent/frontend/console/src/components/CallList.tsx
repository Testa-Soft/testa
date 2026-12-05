import { cn } from "../lib/cn";
import type { CallSummary } from "../lib/api";
import { StatusPill } from "./StatusPill";

export function CallList({
  calls,
  selectedId,
  onSelect,
}: {
  calls: CallSummary[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  if (calls.length === 0) {
    return (
      <div className="text-sm text-slate-500 py-4">
        No LLM calls captured for this stage.
      </div>
    );
  }
  return (
    <ul className="space-y-1">
      {calls.map((c) => {
        const active = selectedId === c.id;
        return (
          <li key={c.id}>
            <button
              type="button"
              onClick={() => onSelect(c.id)}
              className={cn(
                "w-full text-left rounded-md border px-3 py-2",
                active
                  ? "border-indigo-300 bg-indigo-50/60"
                  : "border-slate-200 bg-white hover:bg-slate-50",
              )}
            >
              <div className="flex items-center gap-2 text-sm">
                <span className="font-medium">{c.op}</span>
                <span className="text-xs text-slate-500">
                  {c.provider} · {c.model}
                </span>
                <StatusPill
                  status={c.outcome === "ok" ? "complete" : "failed"}
                />
                <span className="ml-auto text-xs text-slate-500">
                  {(c.durationMs / 1000).toFixed(1)}s
                </span>
              </div>
              <div className="mt-1 text-xs text-slate-500 flex gap-3">
                {c.promptName && (
                  <span className="text-indigo-700">{c.promptName}</span>
                )}
                {c.inputTokens != null && (
                  <span>{c.inputTokens} in / {c.outputTokens ?? "?"} out</span>
                )}
                <span className="ml-auto text-slate-400">
                  {new Date(c.startedAt).toLocaleTimeString()}
                </span>
              </div>
              {c.error && (
                <div className="mt-1 text-xs text-red-600 truncate">
                  {c.error.slice(0, 120)}
                </div>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
