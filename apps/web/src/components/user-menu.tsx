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
        className="rounded-md border border-line px-2.5 py-1.5 text-[13px] text-fg transition-colors hover:border-line-strong"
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
    <div className="flex items-center gap-2">
      <span className="flex items-center gap-2 rounded-md border border-line px-2 py-1">
        <span className="num text-[12px] text-fg">{handle}</span>
        <span className="hidden text-[10px] uppercase tracking-wider text-muted sm:inline">
          {user.role}
        </span>
      </span>
      <button
        type="button"
        onClick={signOut}
        disabled={busy}
        className="rounded-md px-2 py-1 text-[12px] text-muted transition-colors hover:text-fg disabled:opacity-50"
      >
        {busy ? "Signing out…" : "Sign out"}
      </button>
    </div>
  );
}
