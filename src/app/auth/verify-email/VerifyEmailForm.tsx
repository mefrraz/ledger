"use client";

import { useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { useSearchParams } from "next/navigation";
import { brand } from "@/lib/brand";

function VerifyEmailContent() {
  const searchParams = useSearchParams();
  const token = searchParams.get("token") || "";
  const [state, setState] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [message, setMessage] = useState("");
  const [verifiedEmail, setVerifiedEmail] = useState("");

  const handleVerify = async () => {
    setState("loading");
    setMessage("");
    try {
      const res = await fetch("/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      const data = (await res.json()) as { email?: string; error?: string };
      if (!res.ok || data.error) {
        setState("error");
        setMessage(data.error || "Não foi possível verificar o email.");
        return;
      }
      setVerifiedEmail(data.email || "");
      setState("done");
    } catch {
      setState("error");
      setMessage("Não foi possível verificar o email. Tente novamente.");
    }
  };

  if (!token) {
    return (
      <div className="card text-center space-y-3">
        <p className="text-brand-soft">Link inválido ou expirado.</p>
        <p className="text-xs text-brand-muted">Peça um novo email de verificação ao administrador.</p>
        <Link href="/auth/login" className="text-sm text-brand-gold hover:underline">Voltar ao login</Link>
      </div>
    );
  }

  if (state === "done") {
    return (
      <div className="card text-center space-y-3">
        <p className="text-brand-soft">Email confirmado com sucesso{verifiedEmail ? ` (${verifiedEmail})` : ""}.</p>
        <p className="text-xs text-brand-muted">Pode continuar a usar a plataforma normalmente.</p>
        <Link href="/auth/login" className="btn-primary inline-block">Ir para o login</Link>
      </div>
    );
  }

  return (
    <div className="card space-y-4">
      <p className="text-sm text-brand-soft text-center">
        Confirme o endereço de email da sua conta. Este link só pode ser usado uma vez.
      </p>
      {state === "error" && (
        <p className="text-sm text-red-600" role="alert">{message}</p>
      )}
      <button type="button" onClick={handleVerify} disabled={state === "loading"} className="btn-primary w-full">
        {state === "loading" ? "A confirmar..." : "Confirmar email"}
      </button>
      {state === "error" && (
        <p className="text-xs text-brand-muted text-center">
          Se o link expirou, peça um novo email de verificação ao administrador.
        </p>
      )}
    </div>
  );
}

export default function VerifyEmailForm() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-page px-4">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center">
          <Image src={brand.logoUrl} alt={brand.name} width={134} height={40} className="h-10 w-auto mx-auto mb-4" />
          <h2 className="text-lg font-semibold text-brand-dark">Verificação de email</h2>
          <p className="text-sm text-brand-soft mt-1">{brand.name}</p>
        </div>
        <VerifyEmailContent />
      </div>
    </div>
  );
}
