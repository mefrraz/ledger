import { Suspense } from "react";
import { isLocalMode } from "@/lib/config";
import LoginLocalForm from "./LoginLocalForm";
import LoginCloudForm from "./LoginCloudForm";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  if (!isLocalMode()) return <LoginCloudForm />;
  return (
    <Suspense fallback={<div className="flex min-h-screen items-center justify-center bg-page px-4 text-sm text-brand-muted">A carregar...</div>}>
      <LoginLocalForm />
    </Suspense>
  );
}
