"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { markNotificationRead } from "@/app/hr/actions";

export default function MarkReadButton({ id }: { id: string }) {
  const [loading, setLoading] = useState(false);
  const router = useRouter();

  const handle = async () => {
    setLoading(true);
    const r = await markNotificationRead(id);
    if (r.error) {
      toast.error(r.error);
      setLoading(false);
      return;
    }
    toast.success("Marcada como lida");
    window.dispatchEvent(new CustomEvent("notif-cleared"));
    router.refresh();
    setLoading(false);
  };

  return (
    <button onClick={handle} disabled={loading} className="text-xs text-brand-gold font-medium hover:underline">
      {loading ? "…" : "Marcar lida"}
    </button>
  );
}
