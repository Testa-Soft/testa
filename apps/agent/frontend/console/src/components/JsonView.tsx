import { useState } from "react";
import { ChevronRight, ChevronDown } from "lucide-react";

/**
 * Minimal JSON tree viewer. Collapses arrays/objects > 3 keys deep,
 * shows scalars inline. Good enough for inspecting LLM I/O without
 * pulling in a heavy dep.
 */
export function JsonView({
  value,
  level = 0,
  collapsed: defaultCollapsed,
}: {
  value: unknown;
  level?: number;
  collapsed?: boolean;
}) {
  if (value === null) return <span className="text-slate-500">null</span>;
  if (value === undefined) return <span className="text-slate-500">undefined</span>;

  if (typeof value === "string") {
    return <StringValue value={value} />;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return <span className="text-emerald-700">{String(value)}</span>;
  }
  if (Array.isArray(value)) {
    return (
      <Collapsible
        label={`Array(${value.length})`}
        defaultCollapsed={defaultCollapsed ?? level > 1}
      >
        <ul className="ml-3 border-l border-slate-200 pl-3 space-y-0.5">
          {value.map((v, i) => (
            <li key={i}>
              <span className="text-slate-400 mr-2">{i}</span>
              <JsonView value={v} level={level + 1} />
            </li>
          ))}
        </ul>
      </Collapsible>
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return (
      <Collapsible
        label={`Object(${entries.length})`}
        defaultCollapsed={defaultCollapsed ?? level > 1}
      >
        <ul className="ml-3 border-l border-slate-200 pl-3 space-y-0.5">
          {entries.map(([k, v]) => (
            <li key={k}>
              <span className="text-indigo-700 mr-2 font-medium">{k}:</span>
              <JsonView value={v} level={level + 1} />
            </li>
          ))}
        </ul>
      </Collapsible>
    );
  }
  return <span>{String(value)}</span>;
}

function Collapsible({
  label,
  defaultCollapsed,
  children,
}: {
  label: string;
  defaultCollapsed: boolean;
  children: React.ReactNode;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  return (
    <span>
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="inline-flex items-center text-slate-500 hover:text-slate-700 align-middle"
      >
        {collapsed ? (
          <ChevronRight className="w-3 h-3" />
        ) : (
          <ChevronDown className="w-3 h-3" />
        )}
        <span className="ml-1 text-xs">{label}</span>
      </button>
      {!collapsed && children}
    </span>
  );
}

function StringValue({ value }: { value: string }) {
  // Pretty-print embedded JSON when the string itself is JSON — Anthropic
  // text blocks often serialize as a JSON string of structured content.
  if (
    (value.startsWith("{") && value.endsWith("}")) ||
    (value.startsWith("[") && value.endsWith("]"))
  ) {
    try {
      const parsed = JSON.parse(value);
      return (
        <span>
          <span className="text-amber-700 text-xs mr-1">[json]</span>
          <JsonView value={parsed} />
        </span>
      );
    } catch {
      // fall through
    }
  }
  if (value.length > 200) {
    return <LongString value={value} />;
  }
  return (
    <span className="text-rose-700 break-all whitespace-pre-wrap">
      "{value}"
    </span>
  );
}

function LongString({ value }: { value: string }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? value : value.slice(0, 200);
  return (
    <span className="text-rose-700 break-all whitespace-pre-wrap">
      "{shown}
      {!expanded && "…"}"
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="ml-2 text-xs text-indigo-600 hover:underline"
      >
        {expanded ? "collapse" : `show full (${value.length} chars)`}
      </button>
    </span>
  );
}
