import { Link, NavLink, Route, Routes } from "react-router-dom";
import { Sparkles, ListChecks, FileText } from "lucide-react";
import AuditsListPage from "./pages/AuditsListPage";
import AuditDetailPage from "./pages/AuditDetailPage";
import PromptsPage from "./pages/PromptsPage";
import { cn } from "./lib/cn";

export default function App() {
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="border-b border-slate-200 bg-white">
        <div className="max-w-7xl mx-auto px-6 h-14 flex items-center gap-6">
          <Link to="/" className="flex items-center gap-2 font-semibold">
            <Sparkles className="w-5 h-5 text-indigo-600" />
            <span>Testa Operator Console</span>
          </Link>
          <nav className="flex items-center gap-1 ml-6">
            <NavItem to="/" icon={<ListChecks className="w-4 h-4" />} label="Audits" end />
            <NavItem to="/prompts" icon={<FileText className="w-4 h-4" />} label="Prompts" />
          </nav>
        </div>
      </header>
      <main className="max-w-7xl mx-auto px-6 py-6">
        <Routes>
          <Route path="/" element={<AuditsListPage />} />
          <Route path="/audits/:id" element={<AuditDetailPage />} />
          <Route path="/prompts" element={<PromptsPage />} />
        </Routes>
      </main>
    </div>
  );
}

function NavItem({
  to,
  icon,
  label,
  end,
}: {
  to: string;
  icon: React.ReactNode;
  label: string;
  end?: boolean;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        cn(
          "flex items-center gap-2 px-3 py-1.5 rounded-md text-sm transition-colors",
          isActive
            ? "bg-indigo-50 text-indigo-700"
            : "text-slate-600 hover:bg-slate-100",
        )
      }
    >
      {icon}
      <span>{label}</span>
    </NavLink>
  );
}
