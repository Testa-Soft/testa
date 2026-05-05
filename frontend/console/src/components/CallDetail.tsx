import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { api, type CallDetail as CallDetailT } from "../lib/api";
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

  useEffect(() => {
    setData(null);
    setError(null);
    let cancelled = false;
    api
      .getCall(callId)
      .then((r) => !cancelled && setData(r))
      .catch((e) => !cancelled && setError(e));
    return () => {
      cancelled = true;
    };
  }, [callId]);

  if (error) return <ErrorBanner err={error} />;
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-slate-500 py-4">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading call…
      </div>
    );
  }

  const input = tryParse(data.input);
  const output = tryParse(data.output);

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

      <Section title="Input">
        <JsonView value={input} collapsed={false} />
      </Section>

      <Section title="Output">
        <JsonView value={output} collapsed={false} />
      </Section>
    </div>
  );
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
