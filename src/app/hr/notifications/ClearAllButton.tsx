"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { markAllNotificationsRead } from "@/app/hr/actions";

export default function ClearAllButton() {
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  const handle = async () => {
    if (!confirm("Marcar todas as notificações como lidas?")) return;
    setLoading(true);
    const r = await markAllNotificationsRead();
    if (r.error) {
      toast.error(r.error);
    } else {
      toast.success("Todas marcadas como lidas.");
      window.dispatchEvent(new CustomEvent("notif-cleared"));
      router.refresh();
    }
    setLoading(false);
  };

  return (
    <button
      onClick={handle}
      disabled={loading}
      className="text-xs text-brand-muted hover:text-brand-dark transition-colors"
    >
      {loading ? "..." : "Limpar todas"}
    </button>
  );
}
