import { cn } from '../lib/cn';

const STYLES: Record<string, string> = {
  pending: 'bg-slate-100 text-slate-600',
  running: 'bg-amber-100 text-amber-700 animate-pulse',
  complete: 'bg-emerald-100 text-emerald-700',
  failed: 'bg-red-100 text-red-700',
  // Yellow — heartbeat alive but this task is suspiciously quiet.
  stuck: 'bg-yellow-100 text-yellow-800',
  // Orange — orchestrator likely crashed; this is a zombie row.
  stale: 'bg-orange-100 text-orange-800',
};

export function StatusPill({
  status,
  title,
}: {
  status: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={cn(
        'inline-flex items-center px-2 py-0.5 rounded text-xs font-medium',
        STYLES[status] ?? 'bg-slate-100 text-slate-600',
      )}
    >
      {status}
    </span>
  );
}
