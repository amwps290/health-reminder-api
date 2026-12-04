import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  BellRing,
  CalendarDays,
  ChevronRight,
  ClipboardList,
  Ellipsis,
  HeartPulse,
  LayoutDashboard,
  Pill,
  Settings,
  Scale,
  Syringe,
} from "lucide-react";
import { NavLink, Outlet, useLocation } from "react-router-dom";
import { api } from "../api";
import type { SystemStatus } from "../types";
import { LogoutButton } from "./LogoutButton";
import { Modal } from "./Modal";

const primaryNavigation = [
  { to: "/", label: "今日", icon: LayoutDashboard, end: true },
  { to: "/medications", label: "服药", icon: Pill },
  { to: "/injections", label: "注射", icon: Syringe },
  { to: "/events", label: "就诊", icon: CalendarDays },
];

const moreNavigation = [
  { to: "/weights", label: "体重", description: "体重记录与趋势", icon: Scale },
  { to: "/medical", label: "医嘱", description: "医嘱与就诊问题", icon: ClipboardList },
  { to: "/system", label: "系统", description: "调度、投递与备份", icon: Settings },
];

export function AppLayout() {
  const [moreOpen, setMoreOpen] = useState(false);
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  const previousPath = useRef(pathname);
  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    window.scrollTo(0, 0);
    mainRef.current?.focus({ preventScroll: true });
  }, [pathname]);
  const moreLabel = useId();
  const systemStatus = useQuery({
    queryKey: ["system-status"],
    queryFn: () => api<SystemStatus>("/system/status"),
    refetchInterval: 60_000,
  });
  const health = getSidebarHealth(systemStatus.data, systemStatus.isError);
  const inMoreSection = moreNavigation.some(({ to }) => to === pathname);
  const needsAttention = health.tone === "attention" || health.tone === "unavailable";

  return (
    <div className="app-shell">
      <a href="#main-content" className="skip-link">跳到主要内容</a>
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark"><HeartPulse size={22} aria-hidden="true" /></span>
          <span>健康提醒<small>个人健康管理</small></span>
        </div>
        <nav className="side-nav" aria-label="主导航">
          <span className="nav-section-label">日常提醒</span>
          {primaryNavigation.map(({ to, label, icon: Icon, end }) => (
            <NavLink key={to} to={to} end={end} className={({ isActive }) => isActive ? "nav-link active" : "nav-link"}>
              <Icon size={19} aria-hidden="true" /><span>{label}</span>
            </NavLink>
          ))}
          <span id={moreLabel} className="nav-section-label">记录与管理</span>
          <div className="side-nav" role="group" aria-labelledby={moreLabel}>
            {moreNavigation.map(({ to, label, icon: Icon }) => (
              <NavLink key={to} to={to} className={({ isActive }) => isActive ? "nav-link active" : "nav-link"}>
                <Icon size={19} aria-hidden="true" /><span>{label}</span>
              </NavLink>
            ))}
          </div>
        </nav>
        <NavLink to="/system" className={`sidebar-status ${health.tone}`}>
          <BellRing size={17} />
          <span>{health.label}</span>
        </NavLink>
        <LogoutButton className="sidebar-logout" />
      </aside>

      <main ref={mainRef} id="main-content" tabIndex={-1} className="main-content"><Outlet /></main>

      <nav className="bottom-nav" aria-label="主导航">
        {primaryNavigation.map(({ to, label, icon: Icon, end }) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => isActive ? "bottom-link active" : "bottom-link"}>
            <Icon size={21} aria-hidden="true" /><span>{label}</span>
          </NavLink>
        ))}
        <button type="button" className={`bottom-link ${inMoreSection || moreOpen ? "active" : ""}`} aria-haspopup="dialog" aria-expanded={moreOpen} aria-current={inMoreSection ? "true" : undefined} onClick={() => setMoreOpen(true)}>
          <span className="bottom-link-icon"><Ellipsis size={21} aria-hidden="true" />{needsAttention && <i aria-hidden="true" />}</span>
          <span>更多</span>{needsAttention && <span className="visually-hidden">，系统需要检查</span>}
        </button>
      </nav>
      {moreOpen && (
        <Modal title="更多" className="mobile-menu" onClose={() => setMoreOpen(false)}>
          <nav className="mobile-menu-links" aria-label="记录与管理">
            {moreNavigation.map(({ to, label, description, icon: Icon }) => (
              <NavLink key={to} to={to} onClick={() => setMoreOpen(false)}>
                <span className="mobile-menu-icon"><Icon size={20} aria-hidden="true" /></span>
                <span><strong>{label}</strong><small>{to === "/system" && needsAttention ? health.label : description}</small></span>
                <ChevronRight size={18} aria-hidden="true" />
              </NavLink>
            ))}
          </nav>
        </Modal>
      )}
    </div>
  );
}

function getSidebarHealth(
  status: SystemStatus | undefined,
  requestFailed: boolean,
): { tone: SystemStatus["status"] | "checking"; label: string } {
  if (requestFailed) return { tone: "unavailable", label: "状态不可用" };
  if (!status) return { tone: "checking", label: "正在检查调度" };
  if (status.status === "healthy") return { tone: "healthy", label: "调度正常" };
  if (status.status === "attention") return { tone: "attention", label: "需要检查" };
  return { tone: "unavailable", label: "服务不可用" };
}
