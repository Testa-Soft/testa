import { AlertCircle } from "lucide-react";
import type { ApiError } from "../lib/api";

export function ErrorBanner({ err }: { err: unknown }) {
  if (!err) return null;
  const e = err as Partial<ApiError>;
  const message = e.message ?? String(err);
  return (
    <div className="rounded-md border border-red-200 bg-red-50 p-3 flex gap-2 items-start">
      <AlertCircle className="w-4 h-4 text-red-600 mt-0.5 flex-shrink-0" />
      <div className="text-sm text-red-700">
        <div className="font-medium">{message}</div>
        {e.requestId && (
          <div className="text-xs text-red-600/80 mt-1 font-mono">
            requestId: {e.requestId}
          </div>
        )}
      </div>
    </div>
  );
}
