"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiFetch } from "@/lib/api";
import type { User } from "@/lib/types";

export function UserMenu({ user }: { user: User | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  if (!user) {
    return (
      <Link
        href="/login"
        className="flex h-7 items-center rounded-[3px] border border-line px-2.5 text-[11px] text-fg transition-colors hover:border-line-strong"
      >
        Sign in
      </Link>
    );
  }

  const handle = user.studentId ?? user.email.split("@")[0];

  async function signOut() {
    setBusy(true);
    try {
      await apiFetch("/auth/logout", { method: "POST" });
    } finally {
      setBusy(false);
      router.replace("/");
      router.refresh();
    }
  }

  return (
    <div className="flex items-center gap-1">
      <span className="flex h-7 items-center gap-1.5 rounded-[3px] border border-line px-1.5">
        <span className="num text-[11px] text-fg">{handle}</span>
        <span className="hidden text-[9px] uppercase tracking-[0.12em] text-muted sm:inline">
          {user.role}
        </span>
      </span>
      <button
        type="button"
        onClick={signOut}
        disabled={busy}
        className="h-7 rounded-[3px] px-1.5 text-[11px] text-muted transition-colors hover:text-fg disabled:opacity-50"
      >
        {busy ? "…" : "Sign out"}
      </button>
    </div>
  );
}
