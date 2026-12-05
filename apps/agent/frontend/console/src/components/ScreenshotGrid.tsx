import { useEffect, useState } from "react";
import { Loader2, X } from "lucide-react";

interface ManifestPage {
  seq?: number;
  slug?: string;
  url?: string;
  title?: string;
  pageType?: string;
  // Manifest writes relative paths under these keys:
  fullPageScreenshot?: string;
  // Legacy / alternate field names kept for forward-compat:
  fullScreenshotUrl?: string;
  full?: string;
  sections?: ManifestSection[];
}

interface ManifestSection {
  seq?: number;
  slug?: string;
  label?: string;
  // Manifest writes relative paths under this key:
  screenshotPath?: string;
  // Legacy / alternate field names:
  screenshotUrl?: string;
  url?: string;
}

interface Manifest {
  pages?: ManifestPage[];
}

/** Convert a manifest-relative path to an absolute URL served by the API. */
function toAbsoluteUrl(base: string, relativePath: string): string {
  // Already absolute (starts with / or http) — pass through.
  if (relativePath.startsWith("/") || relativePath.startsWith("http")) {
    return relativePath;
  }
  return `/screenshots/${base}/${relativePath}`;
}

export function ScreenshotGrid({ auditId }: { auditId: string }) {
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [loading, setLoading] = useState(true);
  const [lightbox, setLightbox] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch(`/screenshots/${auditId}/manifest.json`)
      .then(async (r) => (r.ok ? ((await r.json()) as Manifest) : null))
      .then((m) => {
        if (cancelled) return;
        setManifest(m);
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [auditId]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-slate-500 py-4 text-sm">
        <Loader2 className="w-4 h-4 animate-spin" />
        Loading manifest…
      </div>
    );
  }
  if (!manifest || !manifest.pages || manifest.pages.length === 0) {
    return (
      <div className="text-sm text-slate-500 py-4">
        No manifest available — crawl may not have completed yet.
      </div>
    );
  }

  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {manifest.pages.map((p) => {
          const rawFullPath =
            p.fullPageScreenshot ?? p.fullScreenshotUrl ?? p.full ?? null;
          const fullUrl = rawFullPath
            ? toAbsoluteUrl(auditId, rawFullPath)
            : null;
          return (
            <div
              key={`${p.seq}-${p.slug}`}
              className="rounded-md border border-slate-200 bg-white overflow-hidden"
            >
              <div className="bg-slate-50 px-3 py-2 border-b border-slate-200 text-xs">
                <div className="font-medium text-slate-900 truncate">
                  {p.title ?? p.slug}
                </div>
                <div className="flex gap-2 text-slate-500 mt-0.5">
                  {p.pageType && (
                    <span className="px-1.5 rounded bg-slate-200 text-slate-700">
                      {p.pageType}
                    </span>
                  )}
                  {p.url && <span className="truncate">{p.url}</span>}
                </div>
              </div>
              {fullUrl && (
                <button
                  type="button"
                  onClick={() => setLightbox(fullUrl)}
                  className="block w-full"
                >
                  <img
                    src={fullUrl}
                    alt={p.title ?? p.slug ?? "page"}
                    className="w-full h-48 object-cover object-top hover:opacity-90 transition-opacity cursor-pointer"
                    loading="lazy"
                  />
                </button>
              )}
              {p.sections && p.sections.length > 0 && (
                <div className="p-2 grid grid-cols-3 gap-1">
                  {p.sections.map((s) => {
                    const rawSectionPath =
                      s.screenshotPath ?? s.screenshotUrl ?? s.url ?? null;
                    const sectionUrl = rawSectionPath
                      ? toAbsoluteUrl(auditId, rawSectionPath)
                      : null;
                    if (!sectionUrl) return null;
                    return (
                      <button
                        key={`${s.seq}-${s.slug}`}
                        type="button"
                        onClick={() => setLightbox(sectionUrl)}
                        title={s.label ?? s.slug}
                        className="rounded overflow-hidden border border-slate-200 hover:border-indigo-300"
                      >
                        <img
                          src={sectionUrl}
                          alt={s.label ?? s.slug ?? "section"}
                          className="w-full h-20 object-cover object-top"
                          loading="lazy"
                        />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {lightbox && (
        <div
          className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-6"
          onClick={() => setLightbox(null)}
        >
          <button
            type="button"
            className="absolute top-4 right-4 text-white hover:text-slate-300"
            onClick={() => setLightbox(null)}
          >
            <X className="w-6 h-6" />
          </button>
          <img
            src={lightbox}
            className="max-w-full max-h-full object-contain"
            alt="screenshot"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
}
