import { useEffect, useMemo, useState } from "react";
import { Loader2, Play, AlertCircle } from "lucide-react";
import {
  api,
  type CallDetail as CallDetailT,
  type ReplayResult,
} from "../lib/api";
import { JsonView } from "./JsonView";
import { ErrorBanner } from "./ErrorBanner";

function tryParse(s: string | null): unknown {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export function CallDetail({ callId }: { callId: string }) {
  const [data, setData] = useState<CallDetailT | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [replaying, setReplaying] = useState(false);
  const [replay, setReplay] = useState<ReplayResult | null>(null);
  const [replayError, setReplayError] = useState<unknown>(null);

  useEffect(() => {
    setData(null);
    setError(null);
    setReplay(null);
    setReplayError(null);
    let cancelled = false;
    api
      .getCall(callId)
      .then((r) => !cancelled && setData(r))
      .catch((e) => !cancelled && setError(e));
    return () => {
      cancelled = true;
    };
  }, [callId]);

  const input = useMemo(() => tryParse(data?.input ?? null), [data]);
  const output = useMemo(() => tryParse(data?.output ?? null), [data]);
  // Hoisted above the early-return below — calling a hook conditionally
  // (i.e. after `if (!data) return …`) is a React rules-of-hooks violation
  // and silently blanks the entire component on the next render.
  const replayOutput = useMemoSafeJSON(replay?.outputText ?? null);

  // Replay is only viable for Claude calls without images.
  const replayable = useMemo(() => {
    if (!data || data.provider !== "claude") return false;
    if (data.input == null) return false;
    const parsed = input as { imageCount?: number } | null;
    if (parsed && typeof parsed === "object" && (parsed.imageCount ?? 0) > 0) {
      return false;
    }
    return true;
  }, [data, input]);

  const onReplay = async () => {
    if (!data) return;
    setReplaying(true);
    setReplayError(null);
    try {
      const r = await api.replayCall(data.id);
      setReplay(r);
    } catch (err) {
      setReplayError(err);
    } finally {
      setReplaying(false);
    }
  };

  if (error) return <ErrorBanner err={error} />;
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-slate-500 py-4">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading call…
      </div>
    );
  }

  return (
    <div className="space-y-4 text-sm">
      <div className="grid grid-cols-2 gap-3 text-xs text-slate-600">
        <Meta label="op" value={data.op} />
        <Meta label="model" value={`${data.provider}/${data.model}`} />
        <Meta label="outcome" value={data.outcome} />
        <Meta label="duration" value={`${(data.durationMs / 1000).toFixed(2)}s`} />
        <Meta
          label="tokens"
          value={
            data.inputTokens != null
              ? `${data.inputTokens} in / ${data.outputTokens ?? "?"} out`
              : "—"
          }
        />
        <Meta label="prompt" value={data.promptName ?? "—"} />
      </div>

      {data.error && (
        <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {data.error}
        </div>
      )}

      {/* Replay control */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onReplay}
          disabled={!replayable || replaying}
          title={
            replayable
              ? "Re-run this call with the current prompt registry"
              : "Replay only works for Claude calls without images"
          }
          className={
            replayable && !replaying
              ? "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-indigo-600 text-white hover:bg-indigo-700 text-sm"
              : "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-slate-200 text-slate-400 cursor-not-allowed text-sm"
          }
        >
          {replaying ? (
            <Loader2 className="w-4 h-4 animate-spin" />
          ) : (
            <Play className="w-4 h-4" />
          )}
          Replay with current prompt
        </button>
        {!replayable && (
          <span className="text-xs text-slate-500 inline-flex items-center gap-1">
            <AlertCircle className="w-3 h-3" />
            {data.provider !== "claude"
              ? "Gemini calls don't capture full input yet"
              : "Image-bearing calls aren't replayable"}
          </span>
        )}
      </div>
      <ErrorBanner err={replayError} />

      <Section title="Input">
        <JsonView value={input} collapsed={false} />
      </Section>

      <Section title="Output">
        <JsonView value={output} collapsed={false} />
      </Section>

      {replay && (
        <Section title={`Replay output · ${(replay.durationMs / 1000).toFixed(1)}s · ${replay.inputTokens ?? "?"}/${replay.outputTokens ?? "?"} tokens`}>
          <JsonView value={replayOutput} collapsed={false} />
        </Section>
      )}
    </div>
  );
}

function useMemoSafeJSON(text: string | null): unknown {
  return useMemo(() => {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }, [text]);
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="uppercase tracking-wide text-[10px] text-slate-400">
        {label}
      </div>
      <div className="font-mono text-slate-700 truncate">{value}</div>
    </div>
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
      <h4 className="text-xs uppercase tracking-wide text-slate-500 mb-1">
        {title}
      </h4>
      <div className="rounded-md border border-slate-200 bg-white p-3 max-h-[480px] overflow-auto font-mono text-xs">
        {children}
      </div>
    </div>
  );
}
