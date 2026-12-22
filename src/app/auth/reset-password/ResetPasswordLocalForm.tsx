"use client";

import { useState, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { signIn } from "next-auth/react";
import Link from "next/link";
import Image from "next/image";
import toast from "react-hot-toast";
import { brand } from "@/lib/brand";
import {
  MIN_PASSWORD_LENGTH,
  PASSWORD_POLICY_HINT,
  passwordPolicyError,
} from "@/lib/password-policy";

function ResetPasswordForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get("token");

  const handleSendEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!email.trim()) { setError("Insira o email."); return; }
    setLoading(true);
    try {
      // A resposta é sempre genérica para não revelar se a conta existe.
      await fetch("/api/auth/forgot-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      setSent(true);
    } catch {
      setError("Não foi possível enviar o pedido. Tente novamente.");
    }
    setLoading(false);
  };

  const handleSetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    if (!token) { setError("Link inválido ou expirado."); return; }
    const policyError = passwordPolicyError(password);
    if (policyError) { setError(policyError); return; }
    if (password !== confirm) { setError("As palavras-passe não coincidem."); return; }
    setLoading(true);
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setError(data.error || "Link inválido ou expirado.");
        setLoading(false);
        return;
      }
      toast.success("Palavra-passe alterada. A iniciar sessão...");
      const signInResult = await signIn("credentials", {
        email: data.email,
        password,
        redirect: false,
        callbackUrl: "/",
      });
      if (signInResult?.error) {
        router.push("/auth/login");
        return;
      }
      window.location.assign("/");
    } catch {
      setError("Não foi possível alterar a palavra-passe. Tente novamente.");
      setLoading(false);
    }
  };

  if (token) {
    return (
      <form onSubmit={handleSetPassword} className="card space-y-4">
        <p className="text-sm text-brand-soft text-center">Defina a sua nova palavra-passe.</p>
        <div>
          <label htmlFor="password" className="label-field">Nova palavra-passe</label>
          <input id="password" type="password" required autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} value={password} onChange={(e) => setPassword(e.target.value)} className="input-field" placeholder={`Mínimo ${MIN_PASSWORD_LENGTH} caracteres`} />
          <p className="text-xs text-brand-muted mt-1">{PASSWORD_POLICY_HINT}</p>
        </div>
        <div>
          <label htmlFor="confirm" className="label-field">Confirmar</label>
          <input id="confirm" type="password" required autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} value={confirm} onChange={(e) => setConfirm(e.target.value)} className="input-field" placeholder="Repita a palavra-passe" />
        </div>
        {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
        <button type="submit" disabled={loading} className="btn-primary w-full">
          {loading ? "A alterar..." : "Alterar palavra-passe"}
        </button>
        <Link href="/auth/login" className="block text-center text-xs text-brand-muted hover:text-brand-gold">Voltar ao login</Link>
      </form>
    );
  }

  if (sent) {
    return (
      <div className="card text-center space-y-3">
        <p className="text-brand-dark font-medium">Pedido recebido</p>
        <p className="text-sm text-brand-soft">Se existir uma conta com esse email, receberá um link para redefinir a palavra-passe.</p>
        <p className="text-xs text-brand-muted">Se não encontrar, verifique o spam.</p>
        <Link href="/auth/login" className="text-sm text-brand-gold hover:underline">Voltar ao login</Link>
      </div>
    );
  }

  return (
    <form onSubmit={handleSendEmail} className="card space-y-4">
      <p className="text-sm text-brand-soft text-center">Insira o seu email para receber um link de recuperação.</p>
      <div>
        <label htmlFor="email" className="label-field">Email</label>
        <input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="input-field" placeholder="nome@exemplo.pt" />
      </div>
      {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
      <button type="submit" disabled={loading} className="btn-primary w-full">
        {loading ? "A enviar..." : "Enviar link de recuperação"}
      </button>
      <Link href="/auth/login" className="block text-center text-xs text-brand-muted hover:text-brand-gold">Voltar ao login</Link>
    </form>
  );
}

export default function ResetPasswordLocalForm() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-page px-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center">
          <Image src={brand.logoUrl} alt={brand.name} width={134} height={40} className="h-10 w-auto mx-auto mb-4" />
          <h2 className="text-lg font-semibold text-brand-dark">Recuperar password</h2>
          <p className="text-sm text-brand-soft mt-1">{brand.name}</p>
        </div>
        <Suspense fallback={<div className="card text-center text-brand-muted text-sm">A carregar...</div>}>
          <ResetPasswordForm />
        </Suspense>
      </div>
    </div>
  );
}
