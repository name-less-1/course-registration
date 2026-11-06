"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ApiError, postJson } from "@/lib/api";
import type { User } from "@/lib/types";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * One form for both ways in, because the failure modes are the same shape.
 *
 * The commit on submit goes through the proxy, so the Set-Cookie the API writes is
 * first-party and the browser stores it without any client-side token handling.
 */
export function AuthForm({
  mode,
  next,
}: {
  mode: "login" | "signup";
  next?: string;
}) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [studentId, setStudentId] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<{
    message: string;
    detail?: React.ReactNode;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const isSignup = mode === "signup";

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    if (!EMAIL.test(email.trim())) {
      setError({ message: "Enter a valid email address." });
      return;
    }
    if (isSignup && password.length < 8) {
      setError({ message: "Passwords need at least 8 characters." });
      return;
    }
    if (isSignup && password !== confirm) {
      setError({ message: "The two passwords do not match." });
      return;
    }
    if (!password) {
      setError({ message: "Enter your password." });
      return;
    }

    setBusy(true);
    try {
      await postJson<{ user: User }>(isSignup ? "/auth/signup" : "/auth/login", {
        email: email.trim(),
        password,
        ...(isSignup && studentId.trim() ? { studentId: studentId.trim() } : {}),
      });
      // replace(), not push(): the form page should not be reachable with Back after
      // signing in. refresh() re-renders the server tree so the shell sees the session.
      router.replace(next && next.startsWith("/") ? next : "/");
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 401) {
          setError({ message: "Email or password is incorrect." });
        } else if (err.status === 409) {
          setError({
            message: "That email is already registered.",
            detail: (
              <>
                <Link href="/login" className="underline underline-offset-2">
                  Sign in instead
                </Link>{" "}
                — your registrations are waiting.
              </>
            ),
          });
        } else if (err.status === 429) {
          setError({ message: "Too many attempts. Wait a minute and try again." });
        } else if (err.status === 400) {
          setError({ message: "The server rejected those details. Check the email and password." });
        } else {
          setError({
            message: `Sign-in failed (HTTP ${err.status}).`,
            detail: "The server answered with an error it does not describe.",
          });
        }
      } else {
        setError({
          message: "Could not reach the server.",
          detail: "Check that the API is running, then try again.",
        });
      }
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <div>
        <label
          htmlFor="email"
          className="mb-1 block text-[11px] uppercase tracking-wider text-muted"
        >
          Email
        </label>
        <input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="w-full rounded-sm border border-line bg-surface-2 px-2.5 py-2 text-[13px] text-fg outline-none placeholder:text-muted focus:border-accent"
          placeholder="you@university.edu"
        />
      </div>

      {isSignup && (
        <div>
          <label
            htmlFor="studentId"
            className="mb-1 flex items-baseline justify-between text-[11px] uppercase tracking-wider text-muted"
          >
            <span>Student ID</span>
            <span className="normal-case tracking-normal text-muted">optional</span>
          </label>
          <input
            id="studentId"
            name="studentId"
            value={studentId}
            onChange={(e) => setStudentId(e.target.value)}
            className="num w-full rounded-sm border border-line bg-surface-2 px-2.5 py-2 text-[13px] text-fg outline-none placeholder:text-muted focus:border-accent"
            placeholder="S1000123"
          />
        </div>
      )}

      <div>
        <label
          htmlFor="password"
          className="mb-1 block text-[11px] uppercase tracking-wider text-muted"
        >
          Password
        </label>
        <input
          id="password"
          name="password"
          type="password"
          autoComplete={isSignup ? "new-password" : "current-password"}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="w-full rounded-sm border border-line bg-surface-2 px-2.5 py-2 text-[13px] text-fg outline-none focus:border-accent"
        />
      </div>

      {isSignup && (
        <div>
          <label
            htmlFor="confirm"
            className="mb-1 block text-[11px] uppercase tracking-wider text-muted"
          >
            Confirm password
          </label>
          <input
            id="confirm"
            name="confirm"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            className="w-full rounded-sm border border-line bg-surface-2 px-2.5 py-2 text-[13px] text-fg outline-none focus:border-accent"
          />
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-sm border border-full/40 bg-full/10 px-2.5 py-2 text-[12px] text-full"
        >
          <p>{error.message}</p>
          {error.detail && (
            <p className="mt-1 text-[11px] text-muted">{error.detail}</p>
          )}
        </div>
      )}

      <button
        type="submit"
        disabled={busy}
        className="w-full rounded-sm border border-accent/50 bg-accent/10 py-2 text-[13px] font-medium text-accent transition-colors hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {busy
          ? isSignup
            ? "Creating account…"
            : "Signing in…"
          : isSignup
            ? "Create account"
            : "Sign in"}
      </button>

      {!isSignup && (
        <button
          type="button"
          onClick={() => {
            setEmail("student@seatlock.test");
            setPassword("seatlock123");
            setError(null);
          }}
          className="w-full text-[11px] text-muted underline-offset-2 hover:text-fg hover:underline"
        >
          Fill the demo student account
        </button>
      )}
    </form>
  );
}
