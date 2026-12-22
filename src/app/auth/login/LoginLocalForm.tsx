"use client";
import { useState } from "react";
import { signIn } from "next-auth/react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import toast from "react-hot-toast";
import { brand } from "@/lib/brand";

function safeRelative(value: string | null): string | null {
  if (!value) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  if (value.startsWith("/auth/")) return null;
  return value;
}

export default function LoginLocalForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const searchParams = useSearchParams();
  const callbackUrl = safeRelative(searchParams.get("callbackUrl"));

  const handle = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    try {
      const result = await signIn("credentials", {
        email: email.trim(),
        password,
        redirect: false,
        callbackUrl: callbackUrl || "/",
      });
      if (!result || result.error) {
        if (result?.code === "rate_limited") {
          toast.error("Demasiadas tentativas. Tente novamente mais tarde.");
        } else {
          toast.error("Email ou password incorretos.");
        }
        setLoading(false);
        return;
      }
      toast.success("Sessão iniciada.");
      window.location.assign(callbackUrl || "/");
    } catch {
      toast.error("Não foi possível iniciar sessão. Tente novamente.");
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-page px-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center">
          <Image src={brand.logoUrl} alt={brand.name} width={134} height={40} className="h-10 w-auto mx-auto mb-4" />
          <p className="text-sm text-brand-soft mt-1">Inicie sessão para continuar</p>
        </div>
        <form onSubmit={handle} className="card space-y-4">
          <div>
            <label htmlFor="email" className="label-field">Email</label>
            <input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="input-field" placeholder="nome@exemplo.pt" />
          </div>
          <div>
            <label htmlFor="password" className="label-field">Password</label>
            <input id="password" type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="input-field" placeholder="••••••••" />
          </div>
          <button type="submit" disabled={loading} className="btn-primary w-full">{loading ? "A entrar…" : "Entrar"}</button>
          <p className="text-center text-xs text-brand-muted">Sem conta? <Link href="/auth/signup" className="font-semibold text-brand-dark hover:text-brand-gold transition-colors">Criar conta</Link></p>
          <p className="text-center"><Link href="/auth/reset-password" className="text-xs text-brand-muted hover:text-brand-gold transition-colors">Esqueci a password</Link></p>
        </form>
      </div>
    </div>
  );
}
