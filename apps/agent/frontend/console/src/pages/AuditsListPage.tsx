import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Loader2, ExternalLink, Plus } from "lucide-react";
import { api, type AuditSummary } from "../lib/api";
import { StatusPill } from "../components/StatusPill";
import { ErrorBanner } from "../components/ErrorBanner";
import { cn } from "../lib/cn";

export default function AuditsListPage() {
  const navigate = useNavigate();
  const [audits, setAudits] = useState<AuditSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [showNew, setShowNew] = useState(false);

  const reload = async () => {
    try {
      const res = await api.listAudits();
      setAudits(res.audits);
    } catch (err) {
      setError(err);
    }
  };

  useEffect(() => {
    reload();
  }, []);

  // Auto-refresh every 5s if any audit is running, so colleagues see the new
  // one move through stages without having to click refresh.
  useEffect(() => {
    if (!audits) return;
    const hasRunning = audits.some(
      (a) => a.status === "running" || a.status === "pending",
    );
    if (!hasRunning) return;
    const handle = setInterval(reload, 5000);
    return () => clearInterval(handle);
  }, [audits]);

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h1 className="text-2xl font-semibold">Recent audits</h1>
        <button
          type="button"
          onClick={() => setShowNew((v) => !v)}
          className={cn(
            "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm",
            showNew
              ? "bg-slate-200 text-slate-700"
              : "bg-indigo-600 text-white hover:bg-indigo-700",
          )}
        >
          <Plus className="w-4 h-4" />
          {showNew ? "Cancel" : "New audit"}
        </button>
      </div>

      {showNew && (
        <NewAuditForm
          onStarted={(id) => {
            setShowNew(false);
            navigate(`/audits/${id}`);
          }}
        />
      )}

      <ErrorBanner err={error} />

      {audits === null && !error && (
        <div className="flex items-center gap-2 text-slate-500 py-8">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading audits…
        </div>
      )}

      {audits && audits.length === 0 && (
        <div className="rounded-md border border-slate-200 bg-white p-8 text-center text-slate-500">
          No audits yet. Run one from the CRO sandbox to populate this list.
        </div>
      )}

      {audits && audits.length > 0 && (
        <div className="rounded-md border border-slate-200 bg-white overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600 text-xs uppercase tracking-wide">
              <tr>
                <th className="text-left px-4 py-2 font-medium">URL / name</th>
                <th className="text-left px-4 py-2 font-medium">Status</th>
                <th className="text-left px-4 py-2 font-medium">Step</th>
                <th className="text-left px-4 py-2 font-medium">Created</th>
                <th className="text-left px-4 py-2 font-medium w-24">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {audits.map((a) => (
                <tr key={a.id} className="hover:bg-slate-50">
                  <td className="px-4 py-2.5">
                    <div className="flex flex-col">
                      <span className="font-medium text-slate-900 truncate max-w-md">
                        {a.startUrl ?? a.name ?? a.id}
                      </span>
                      {a.objective && (
                        <span className="text-xs text-slate-500 truncate max-w-md">
                          {a.objective}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-4 py-2.5">
                    <StatusPill status={a.status} />
                  </td>
                  <td className="px-4 py-2.5 text-slate-600">
                    {a.step ?? "—"}
                  </td>
                  <td className="px-4 py-2.5 text-slate-600 whitespace-nowrap">
                    {new Date(a.createdAt).toLocaleString()}
                  </td>
                  <td className="px-4 py-2.5">
                    <Link
                      to={`/audits/${a.id}`}
                      className="inline-flex items-center gap-1 text-indigo-600 hover:text-indigo-800 text-sm"
                    >
                      Inspect <ExternalLink className="w-3 h-3" />
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function NewAuditForm({ onStarted }: { onStarted: (id: string) => void }) {
  const [startUrl, setStartUrl] = useState("");
  const [name, setName] = useState("");
  const [objective, setObjective] = useState("");
  const [trafficVolume, setTrafficVolume] = useState("");
  const [monthlyTransactions, setMonthlyTransactions] = useState("");
  const [maxPages, setMaxPages] = useState("10");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<unknown>(null);

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const res = await api.startAudit({
        startUrl: startUrl.trim(),
        name: name.trim() || undefined,
        objective: objective.trim() || undefined,
        trafficVolume: trafficVolume.trim() || undefined,
        monthlyTransactions: monthlyTransactions.trim() || undefined,
        maxPages: Number.isFinite(Number(maxPages))
          ? Number(maxPages)
          : undefined,
        // Console-initiated audits chain straight through to a roadmap
        // (no manual "pick test ideas" step). Crobot-initiated audits
        // still gate roadmap on a follow-up POST.
        autoRoadmap: true,
      });
      onStarted(res.auditId);
    } catch (e2) {
      setErr(e2);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={onSubmit}
      className="rounded-md border border-slate-200 bg-white p-4 space-y-3"
    >
      <h2 className="font-semibold text-slate-700">Start a new audit</h2>
      <p className="text-xs text-slate-500">
        Audits run in the background. You'll be redirected to the inspector
        page where you can watch each stage and the LLM calls behind it as
        they land.
      </p>

      <ErrorBanner err={err} />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <Field
          label="Start URL"
          required
          value={startUrl}
          onChange={setStartUrl}
          placeholder="example.com"
          // Deliberately not type="url": native validation would reject a bare
          // domain. The backend normalizes incomplete input to a full URL.
          type="text"
        />
        <Field
          label="Name (optional)"
          value={name}
          onChange={setName}
          placeholder="e.g. Acme Q3 audit"
        />
        <Field
          label="Objective (optional)"
          value={objective}
          onChange={setObjective}
          placeholder="What's the conversion goal?"
        />
        <Field
          label="Max pages"
          value={maxPages}
          onChange={setMaxPages}
          type="number"
        />
        <Field
          label="Traffic volume (optional)"
          value={trafficVolume}
          onChange={setTrafficVolume}
          placeholder="e.g. 50k monthly"
        />
        <Field
          label="Monthly transactions (optional)"
          value={monthlyTransactions}
          onChange={setMonthlyTransactions}
          placeholder="e.g. 1.2k"
        />
      </div>

      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={busy || !startUrl.trim()}
          className={cn(
            "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm",
            busy || !startUrl.trim()
              ? "bg-slate-200 text-slate-400 cursor-not-allowed"
              : "bg-indigo-600 text-white hover:bg-indigo-700",
          )}
        >
          {busy && <Loader2 className="w-4 h-4 animate-spin" />}
          Start audit
        </button>
        <span className="text-xs text-slate-500">
          Tip: any prompt overrides on{" "}
          <Link to="/prompts" className="text-indigo-600 hover:underline">
            /prompts
          </Link>{" "}
          apply to this run.
        </span>
      </div>
    </form>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  required,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  required?: boolean;
  type?: string;
}) {
  return (
    <label className="block text-sm">
      <span className="text-xs text-slate-600">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        required={required}
        className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
      />
    </label>
  );
}
