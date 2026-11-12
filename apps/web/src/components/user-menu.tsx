"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiFetch } from "@/lib/api";
import type { User } from "@/lib/types";

/**
 * Two states, one height. Signed out it is the only bordered call to action in the shell;
 * signed in it is a nameplate — the handle in mono, the role as a micro-label — and the
 * way out is a ghost button, not a second bordered box competing with it.
 */
export function UserMenu({ user }: { user: User | null }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  if (!user) {
    return (
      <Link
        href="/login"
        className="flex h-8 items-center rounded-[3px] border border-line px-3 text-body text-fg transition-colors hover:border-line-strong"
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
    <div className="flex items-center gap-1.5">
      <span className="flex h-8 items-center gap-2 rounded-[3px] border border-line pl-2 pr-2.5">
        <span className="num text-caption text-fg">{handle}</span>
        <span className="label hidden sm:inline">{user.role}</span>
      </span>
      <button
        type="button"
        onClick={signOut}
        disabled={busy}
        className="h-8 rounded-[3px] px-1.5 text-caption text-muted transition-colors hover:text-fg disabled:opacity-50"
      >
        {busy ? "…" : "Sign out"}
      </button>
    </div>
  );
}
