"use client";
import { useRouter, usePathname } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { signOut } from "next-auth/react";
import toast from "react-hot-toast";
import { brand } from "@/lib/brand";

const NAV = [
  { href: "/worker/dashboard", label: "Início", icon: "🏠" },
  { href: "/worker/sheet/new", label: "Nova Folha", icon: "📝" },
  { href: "/worker/settings", label: "Definições", icon: "⚙️" },
];

export default function WorkerShell({ userName, children }: { userName: string; children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();

  const handleSignOut = async () => {
    try {
      await signOut({ redirect: false });
    } catch {
      // seguimos para o login mesmo que o pedido falhe
    }
    toast.success("Sessão terminada.");
    window.location.assign("/auth/login");
  };

  const isActive = (href: string) => pathname === href || (href !== "/worker/dashboard" && pathname.startsWith(href));

  return (
    <div className="min-h-screen bg-page pb-16 lg:pb-0">
      <nav className="bg-white border-b border-brand-light/30 hidden lg:block">
        <div className="mx-auto max-w-5xl px-4 sm:px-6 h-14 flex items-center justify-between">
          <div className="flex items-center gap-8">
            <Link href="/worker/dashboard" className="flex items-center gap-3">
              <Image src={brand.logoUrl} alt={brand.name} width={80} height={24} className="h-6 w-auto" />
              <span className="text-[10px] tracking-[.2em] uppercase text-brand-muted font-semibold">{brand.name}</span>
            </Link>
            <div className="flex items-center gap-1">
              {NAV.map((item) => (
                <Link key={item.href} href={item.href}
                  className={`px-3 py-1.5 rounded-lg text-sm font-medium transition-colors ${isActive(item.href) ? "bg-brand-gold/20 text-brand-dark" : "text-brand-soft hover:text-brand-dark hover:bg-brand-light/10"}`}>
                  {item.label}
                </Link>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-4">
            {userName && <span className="text-sm text-brand-soft">{userName}</span>}
            <button onClick={handleSignOut} className="text-xs text-brand-muted hover:text-brand-dark transition-colors">Sair</button>
          </div>
        </div>
      </nav>

      <nav className="bg-white border-b border-brand-light/30 lg:hidden">
        <div className="mx-auto px-4 h-12 flex items-center justify-between">
          <Link href="/worker/dashboard" className="flex items-center gap-2">
            <Image src={brand.logoUrl} alt={brand.name} width={67} height={20} className="h-5 w-auto" />
            <span className="text-[10px] tracking-[.2em] uppercase text-brand-muted font-semibold">{brand.shortName}</span>
          </Link>
          <div className="flex items-center gap-3">
            {userName && <span className="text-xs text-brand-soft max-w-[120px] truncate">{userName}</span>}
            <button onClick={handleSignOut} className="text-xs text-brand-muted hover:text-brand-dark transition-colors">Sair</button>
          </div>
        </div>
      </nav>

      <main className="mx-auto max-w-5xl px-4 sm:px-6 py-6 lg:py-8">{children}</main>

      <nav className="lg:hidden fixed bottom-0 left-0 right-0 bg-white border-t border-brand-light/30 z-40 safe-area-bottom">
        <div className="flex items-center justify-around h-14">
          {NAV.map((item) => (
            <Link key={item.href} href={item.href}
              className={`flex flex-col items-center justify-center gap-0.5 min-w-[64px] py-1 transition-colors ${isActive(item.href) ? "text-brand-dark" : "text-brand-muted"}`}>
              <span className="text-lg">{item.icon}</span>
              <span className="text-[10px] font-medium">{item.label}</span>
            </Link>
          ))}
        </div>
      </nav>
    </div>
  );
}
