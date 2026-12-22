"use client";

import { useState, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import Image from "next/image";
import Link from "next/link";
import toast from "react-hot-toast";
import { brand } from "@/lib/brand";
import {
  MIN_PASSWORD_LENGTH,
  PASSWORD_POLICY_HINT,
  passwordPolicyError,
} from "@/lib/password-policy";

function SetPasswordForm() {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get("token");

  const handle = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!token) { setError("Link inválido ou expirado."); return; }
    const policyError = passwordPolicyError(password);
    if (policyError) { setError(policyError); return; }
    if (password !== confirm) { setError("As palavras-passe não coincidem."); return; }
    setLoading(true);

    try {
      const res = await fetch("/api/auth/set-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setError(data.error || "Token inválido ou já utilizado.");
        setLoading(false);
        return;
      }

      toast.success("Palavra-passe definida. A iniciar sessão...");
      const signInResult = await signIn("credentials", {
        email: data.email,
        password,
        redirect: false,
        callbackUrl: "/",
      });
      if (signInResult?.error) {
        toast.error("Conta ativada. Inicie sessão manualmente.");
        router.push("/auth/login");
        return;
      }
      window.location.assign("/");
    } catch {
      setError("Não foi possível definir a palavra-passe. Tente novamente.");
      setLoading(false);
    }
  };

  if (!token) {
    return (
      <div className="card text-center space-y-3">
        <p className="text-brand-soft">Link inválido ou expirado.</p>
        <p className="text-xs text-brand-muted">Contacte o administrador para receber um novo convite.</p>
        <Link href="/auth/login" className="text-sm text-brand-gold hover:underline">Voltar ao login</Link>
      </div>
    );
  }

  return (
    <form onSubmit={handle} className="card space-y-4">
      <p className="text-sm text-brand-soft text-center">Defina a sua palavra-passe para aceder à plataforma.</p>
      <div>
        <label htmlFor="password" className="label-field">Palavra-passe</label>
        <input id="password" type="password" required autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} value={password} onChange={(e) => setPassword(e.target.value)} className="input-field" placeholder={`Mínimo ${MIN_PASSWORD_LENGTH} caracteres`} />
        <p className="text-xs text-brand-muted mt-1">{PASSWORD_POLICY_HINT}</p>
      </div>
      <div>
        <label htmlFor="confirm" className="label-field">Confirmar palavra-passe</label>
        <input id="confirm" type="password" required autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} value={confirm} onChange={(e) => setConfirm(e.target.value)} className="input-field" placeholder="Repita a palavra-passe" />
      </div>
      {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
      <button type="submit" disabled={loading} className="btn-primary w-full">
        {loading ? "A definir..." : "Definir palavra-passe"}
      </button>
    </form>
  );
}

export default function SetPasswordLocalForm() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-page px-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center">
          <Image src={brand.logoUrl} alt={brand.name} width={134} height={40} className="h-10 w-auto mx-auto mb-4" />
          <h2 className="text-lg font-semibold text-brand-dark">Bem-vindo</h2>
          <p className="text-sm text-brand-soft mt-1">Ativar conta</p>
        </div>
        <Suspense fallback={<div className="card text-center text-brand-muted text-sm">A carregar...</div>}>
          <SetPasswordForm />
        </Suspense>
      </div>
    </div>
  );
}
