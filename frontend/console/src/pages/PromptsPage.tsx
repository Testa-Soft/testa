import { useEffect, useMemo, useState } from "react";
import { Loader2, Save, RotateCcw, Pencil, CheckCircle2 } from "lucide-react";
import { api, type PromptInfo } from "../lib/api";
import { ErrorBanner } from "../components/ErrorBanner";
import { cn } from "../lib/cn";

export default function PromptsPage() {
  const [prompts, setPrompts] = useState<PromptInfo[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [draft, setDraft] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);

  const reload = async () => {
    setError(null);
    try {
      const r = await api.listPrompts();
      setPrompts(r.prompts);
      if (!selectedName && r.prompts.length > 0) {
        setSelectedName(r.prompts[0]!.name);
        setDraft(r.prompts[0]!.override ?? r.prompts[0]!.canonical);
      }
    } catch (err) {
      setError(err);
    }
  };

  useEffect(() => {
    reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = useMemo(
    () => prompts?.find((p) => p.name === selectedName) ?? null,
    [prompts, selectedName],
  );

  // Sync draft when selection changes
  useEffect(() => {
    if (selected) {
      setDraft(selected.override ?? selected.canonical);
    }
  }, [selectedName]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty =
    selected !== null &&
    draft !== (selected.override ?? selected.canonical);

  const onSave = async () => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      await api.savePrompt(selected.name, draft);
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1500);
      await reload();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const onRevert = async () => {
    if (!selected) return;
    if (!selected.override) {
      // Just reset draft to canonical
      setDraft(selected.canonical);
      return;
    }
    setSaving(true);
    try {
      await api.revertPrompt(selected.name);
      await reload();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-baseline justify-between">
        <h1 className="text-2xl font-semibold">Prompt registry</h1>
        <p className="text-sm text-slate-500">
          Edit a system prompt to change how that pipeline stage behaves on the
          next audit run. Changes apply immediately — no deploy needed.
        </p>
      </div>

      <ErrorBanner err={error} />

      {!prompts && !error && (
        <div className="flex items-center gap-2 text-slate-500 py-8">
          <Loader2 className="w-4 h-4 animate-spin" />
          Loading prompts…
        </div>
      )}

      {prompts && (
        <div className="grid grid-cols-12 gap-4">
          {/* List */}
          <aside className="col-span-12 lg:col-span-4">
            <ul className="space-y-1">
              {prompts.map((p) => {
                const active = p.name === selectedName;
                return (
                  <li key={p.name}>
                    <button
                      type="button"
                      onClick={() => setSelectedName(p.name)}
                      className={cn(
                        "w-full text-left rounded-md border px-3 py-2",
                        active
                          ? "border-indigo-300 bg-indigo-50/60"
                          : "border-slate-200 bg-white hover:bg-slate-50",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{p.label}</span>
                        {p.override && (
                          <Pencil className="w-3.5 h-3.5 text-amber-600" />
                        )}
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5">
                        <span className="font-mono">{p.name}</span> ·{" "}
                        <span>{p.stage}</span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>

          {/* Editor */}
          <section className="col-span-12 lg:col-span-8 space-y-3">
            {selected ? (
              <>
                <div>
                  <h2 className="font-semibold">{selected.label}</h2>
                  <p className="text-sm text-slate-600 mt-0.5">
                    {selected.description}
                  </p>
                  <div className="text-xs text-slate-500 mt-1 font-mono">
                    {selected.name}
                    {selected.override && (
                      <span className="ml-2 text-amber-700">
                        · overridden
                        {selected.overrideUpdatedAt &&
                          ` (${new Date(selected.overrideUpdatedAt).toLocaleString()})`}
                      </span>
                    )}
                  </div>
                </div>

                <textarea
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  className="w-full min-h-[400px] rounded-md border border-slate-300 bg-white px-3 py-2 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  spellCheck={false}
                />

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={onSave}
                    disabled={!dirty || saving}
                    className={cn(
                      "inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm",
                      dirty && !saving
                        ? "bg-indigo-600 text-white hover:bg-indigo-700"
                        : "bg-slate-200 text-slate-400 cursor-not-allowed",
                    )}
                  >
                    {saving ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Save className="w-4 h-4" />
                    )}
                    Save override
                  </button>

                  <button
                    type="button"
                    onClick={onRevert}
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-sm"
                  >
                    <RotateCcw className="w-4 h-4" />
                    {selected.override ? "Revert to canonical" : "Reset draft"}
                  </button>

                  {savedFlash && (
                    <span className="inline-flex items-center gap-1 text-emerald-700 text-sm">
                      <CheckCircle2 className="w-4 h-4" /> Saved
                    </span>
                  )}

                  <span className="ml-auto text-xs text-slate-500">
                    {draft.length} chars
                  </span>
                </div>

                {selected.override && (
                  <details className="rounded-md border border-slate-200 bg-slate-50 text-sm">
                    <summary className="px-3 py-2 cursor-pointer text-slate-600">
                      Show canonical (original)
                    </summary>
                    <pre className="px-3 py-2 whitespace-pre-wrap font-mono text-xs text-slate-700 max-h-64 overflow-auto">
                      {selected.canonical}
                    </pre>
                  </details>
                )}
              </>
            ) : (
              <div className="text-sm text-slate-500">Pick a prompt on the left.</div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
