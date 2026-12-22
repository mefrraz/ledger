"use client";

import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { useEffect, useState } from "react";
import { signOut } from "next-auth/react";
import toast from "react-hot-toast";
import { brand } from "@/lib/brand";

const NAV = [
  { href: "/hr", label: "Dashboard", exact: true },
  { href: "/hr/users", label: "Utilizadores" },
  { href: "/hr/users/import", label: "Importar CSV" },
  { href: "/hr/invites", label: "Convites" },
  { href: "/hr/projects", label: "Obras" },
  { href: "/hr/clients", label: "Clientes" },
  { href: "/hr/reports", label: "Relatórios" },
  { href: "/hr/emails", label: "Emails" },
  { href: "/hr/emails/log", label: "Registo de emails" },
  { href: "/hr/auditoria", label: "Auditoria" },
  { href: "/hr/monitorizacao", label: "Monitorização" },
  { href: "/hr/notifications", label: "Notificações", badge: true },
  { href: "/hr/api-keys", label: "API Keys" },
  { href: "/hr/mcp", label: "MCP" },
];

export default function HRShell({
  userName,
  notifCount: initialNotifCount,
  children,
}: {
  userName: string;
  notifCount: number;
  children: React.ReactNode;
}) {
  const [notifCount, setNotifCount] = useState(initialNotifCount);
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    setNotifCount(initialNotifCount);
  }, [initialNotifCount, pathname]);

  useEffect(() => {
    const handler = () => router.refresh();
    window.addEventListener("notif-cleared", handler);
    return () => window.removeEventListener("notif-cleared", handler);
  }, [router]);

  const handleSignOut = async () => {
    try {
      await signOut({ redirect: false });
    } catch {
      // mesmo que o pedido falhe, seguimos para o login
    }
    toast.success("Sessão terminada.");
    window.location.assign("/auth/login");
  };

  // Item ativo = correspondência mais específica (ex.: /hr/users/import não
  // destaca também /hr/users; /hr/emails/log não destaca /hr/emails).
  const activeHref = NAV.reduce<string | null>((best, item) => {
    const matches = item.exact ? pathname === item.href : pathname.startsWith(item.href);
    if (!matches) return best;
    if (!best) return item.href;
    return item.href.length > best.length ? item.href : best;
  }, null);
  const isActive = (item: (typeof NAV)[0]) => activeHref === item.href;

  return (
    <div className="min-h-screen flex">
      <aside className="w-60 bg-white border-r border-brand-light/30 flex-col shrink-0 hidden lg:flex fixed top-0 left-0 h-full z-40">
        <Link href="/hr" className="flex items-center gap-3 px-5 py-5 border-b border-brand-light/30">
          <Image src={brand.logoUrl} alt={brand.name} width={80} height={24} className="h-6 w-auto" />
        </Link>
        <nav className="flex-1 px-3 py-4 space-y-0.5">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href} className={isActive(item) ? "nav-link-active" : "nav-link"}>
              <span className="flex items-center gap-2">
                {item.label}
                {item.badge && notifCount > 0 && (
                  <span className="bg-red-500 text-white text-[10px] font-bold rounded-full px-1.5 py-0.5 leading-none">{notifCount}</span>
                )}
              </span>
            </Link>
          ))}
        </nav>
        <div className="px-4 py-4 border-t border-brand-light/30 space-y-1">
          <div className="flex items-center justify-between">
            <p className="text-xs text-brand-soft font-medium truncate">{userName}</p>
          </div>
          <div className="flex items-center gap-2">
            <Link href="/hr/settings" className="text-brand-muted hover:text-brand-dark transition-colors" title="Definições">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
            </Link>
            <button onClick={handleSignOut} className="text-xs text-brand-muted hover:text-brand-dark transition-colors">Sair</button>
          </div>
        </div>
      </aside>

      <div className="lg:hidden fixed top-0 left-0 right-0 bg-white border-b border-brand-light/30 z-50 px-3 py-2.5 flex items-center gap-2">
        <Link href="/hr" className="shrink-0"><Image src={brand.logoUrl} alt={brand.name} width={67} height={20} className="h-5 w-auto" /></Link>
        <div className="flex items-center gap-1 overflow-x-auto flex-1 no-scrollbar">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href}
              className={`text-xs px-2 py-1 rounded-lg font-medium whitespace-nowrap ${isActive(item) ? "bg-brand-gold/20 text-brand-dark" : "text-brand-soft"}`}>
              {item.label}
            </Link>
          ))}
        </div>
        <Link href="/hr/settings" aria-label="Definições" title="Definições" className="text-xs text-brand-muted px-1 shrink-0">⚙️</Link>
        <button onClick={handleSignOut} className="text-xs text-brand-muted ml-1 shrink-0">Sair</button>
      </div>

      <main className="flex-1 bg-page min-h-screen lg:ml-60">
        <div className="p-4 sm:p-6 lg:p-8 pt-14 lg:pt-8">{children}</div>
      </main>
    </div>
  );
}
