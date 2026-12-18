import { Suspense } from "react";
import { isLocalMode } from "@/lib/config";
import VerifyEmailForm from "./VerifyEmailForm";

export const dynamic = "force-dynamic";

export default function VerifyEmailPage() {
  if (!isLocalMode()) {
    return (
      <div className="card text-center space-y-3">
        <p className="text-brand-soft">A verificação de email está disponível apenas no modo local.</p>
      </div>
    );
  }
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-page px-4 text-sm text-brand-muted">A carregar...</div>}>
      <VerifyEmailForm />
    </Suspense>
  );
}
