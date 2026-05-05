import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Loader2, ExternalLink } from "lucide-react";
import { api, type AuditSummary } from "../lib/api";
import { StatusPill } from "../components/StatusPill";
import { ErrorBanner } from "../components/ErrorBanner";

export default function AuditsListPage() {
  const [audits, setAudits] = useState<AuditSummary[] | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .listAudits()
      .then((res) => !cancelled && setAudits(res.audits))
      .catch((err) => !cancelled && setError(err));
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h1 className="text-2xl font-semibold">Recent audits</h1>
        <p className="text-sm text-slate-500">
          Pick an audit to inspect every pipeline stage and tune prompts.
        </p>
      </div>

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
