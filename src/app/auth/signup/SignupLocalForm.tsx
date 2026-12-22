"use client";
import { useState } from "react";
import { signIn } from "next-auth/react";
import Link from "next/link";
import Image from "next/image";
import toast from "react-hot-toast";
import { formatName } from "@/lib/utils";
import { brand } from "@/lib/brand";
import {
  MIN_PASSWORD_LENGTH,
  PASSWORD_POLICY_HINT,
  passwordPolicyError,
} from "@/lib/password-policy";

function errorMessage(code: string | undefined, fallback: string | undefined): string {
  switch (code) {
    case "REGISTRATION_DISABLED":
      return "O registo está desativado. Contacte o administrador para criar a sua conta.";
    case "INVITE_EXPIRED":
      return "Este convite expirou.";
    case "INVITE_USED":
      return "Este convite já foi usado.";
    case "INVITE_INVALID":
      return "Código de convite inválido.";
    case "CONFLICT":
      return "Já existe uma conta com este email.";
    case "PASSWORD_POLICY":
      return fallback || "A password não cumpre os requisitos.";
    case "RATE_LIMITED":
      return "Demasiadas tentativas. Tente novamente mais tarde.";
    default:
      return fallback || "Não foi possível criar a conta. Tente novamente.";
  }
}

export default function SignupLocalForm() {
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const handle = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    const policyError = passwordPolicyError(password);
    if (policyError) { setError(policyError); return; }
    setLoading(true);
    try {
      const checkRes = await fetch("/api/auth/check-invite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: inviteCode }),
      });
      const checkData = await checkRes.json();
      if (checkData.disabled) {
        setError("O registo está desativado. Contacte o administrador para criar a sua conta.");
        setLoading(false);
        return;
      }
      if (!checkData.valid) {
        setError(
          checkData.reason === "expired"
            ? "Este convite expirou."
            : checkData.reason === "used"
              ? "Este convite já foi usado."
              : "Código de convite inválido."
        );
        setLoading(false);
        return;
      }

      const formattedName = formatName(fullName);
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: inviteCode, full_name: formattedName, email: email.trim(), password }),
      });
      const data = await res.json();
      if (!res.ok || data.error) {
        setError(errorMessage(data.code, data.error));
        setLoading(false);
        return;
      }

      const role = data.profile?.role;
      const target = role === "admin" || role === "hr" ? "/hr" : "/worker/dashboard";
      const signInResult = await signIn("credentials", {
        email: email.trim().toLowerCase(),
        password,
        redirect: false,
        callbackUrl: target,
      });
      if (signInResult?.error) {
        toast.success("Conta criada. Inicie sessão.");
        window.location.assign("/auth/login");
        return;
      }
      toast.success("Conta criada!");
      window.location.assign(target);
    } catch {
      setError("Não foi possível criar a conta. Tente novamente.");
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-page px-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center">
          <Image src={brand.logoUrl} alt={brand.name} width={134} height={40} className="h-10 w-auto mx-auto mb-4" />
          <h2 className="text-lg font-semibold text-brand-dark">Criar conta</h2>
          <p className="text-sm text-brand-soft mt-1">Registo de trabalhador</p>
        </div>
        <form onSubmit={handle} className="card space-y-4">
          <div>
            <label htmlFor="inviteCode" className="label-field">Código de convite</label>
            <input id="inviteCode" type="text" required value={inviteCode} onChange={(e) => setInviteCode(e.target.value.toUpperCase())} className="input-field" placeholder="Código fornecido pela organização" />
          </div>
          <div>
            <label htmlFor="fullName" className="label-field">Nome completo</label>
            <input id="fullName" type="text" required value={fullName} onChange={(e) => setFullName(e.target.value)} onBlur={() => setFullName(formatName(fullName))} className="input-field" placeholder="João Silva" />
          </div>
          <div>
            <label htmlFor="email" className="label-field">Email</label>
            <input id="email" type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} className="input-field" placeholder="o.seu@email.com" />
          </div>
          <div>
            <label htmlFor="password" className="label-field">Password</label>
            <input id="password" type="password" required autoComplete="new-password" minLength={MIN_PASSWORD_LENGTH} value={password} onChange={(e) => setPassword(e.target.value)} className="input-field" placeholder={`Mínimo ${MIN_PASSWORD_LENGTH} caracteres`} />
            <p className="text-xs text-brand-muted mt-1">{PASSWORD_POLICY_HINT}</p>
          </div>
          {error && <p className="text-sm text-red-600" role="alert">{error}</p>}
          <button type="submit" disabled={loading} className="btn-primary w-full">{loading ? "A criar conta…" : "Criar conta"}</button>
          <p className="text-center text-xs text-brand-muted">Já tem conta? <Link href="/auth/login" className="font-semibold text-brand-dark hover:text-brand-gold transition-colors">Entrar</Link></p>
        </form>
      </div>
    </div>
  );
}
