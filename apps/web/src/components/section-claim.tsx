"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ApiError, postJson } from "@/lib/api";
import type { ClaimResult } from "@/lib/types";

type Outcome = "full" | "paused" | "denied" | "error";

const BASE =
  "block w-full rounded-[3px] border px-3 py-3 text-center text-body font-medium transition-colors";

/**
 * The claim control on the section page. It repeats the catalogue's state machine on
 * purpose: the same status codes must produce the same words wherever a student can
 * press the button, or the interface teaches two different truths.
 */
export function SectionClaim({
  section,
  registered,
  signedIn,
  open,
  clashes,
}: {
  section: { id: string; available: number };
  registered: boolean;
  signedIn: boolean;
  open: boolean;
  clashes: string[];
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [done, setDone] = useState(false);
  const [seatLeft, setSeatLeft] = useState(section.available);
  const key = useRef<string | null>(null);

  async function claim() {
    setPending(true);
    setOutcome(null);
    const idempotencyKey = key.current ?? crypto.randomUUID();
    key.current = idempotencyKey;

    try {
      await postJson<ClaimResult>("/registrations", {
        sectionId: section.id,
        idempotencyKey,
      });
      key.current = null;
      setDone(true);
      setSeatLeft((n) => Math.max(0, n - 1));
      router.refresh();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 409) {
          key.current = null;
          setOutcome("full");
          setSeatLeft(0);
          router.refresh();
        } else if (err.status === 503) {
          setOutcome("paused");
        } else if (err.status === 403) {
          setOutcome("denied");
        } else if (err.status === 401) {
          router.push(`/login?next=${encodeURIComponent(`/sections/${section.id}`)}`);
        } else {
          setOutcome("error");
        }
      } else {
        setOutcome("error");
      }
    } finally {
      setPending(false);
    }
  }

  if (registered || done) {
    return (
      <div className={`${BASE} animate-rise border-avail/40 bg-avail/10 text-avail`}>
        <span aria-hidden className="mr-1 text-[11px]">✓</span>
        Registered
        <span className="mt-1 block text-caption font-normal text-muted">
          This section is in your week.
        </span>
        <Link
          href="/schedule"
          className="mt-1 block text-caption font-normal text-accent hover:underline"
        >
          See it on your timetable →
        </Link>
      </div>
    );
  }

  if (!signedIn) {
    return (
      <Link
        href={`/login?next=${encodeURIComponent(`/sections/${section.id}`)}`}
        className={`${BASE} border-line bg-surface-2 text-fg hover:border-line-strong`}
      >
        Sign in to claim
      </Link>
    );
  }

  if (!open) {
    return (
      <div className={`${BASE} border-line bg-surface-2 text-muted`}>
        Registration closed
        <span className="mt-1 block text-caption font-normal">
          The window for this term is not open.
        </span>
      </div>
    );
  }

  if (seatLeft <= 0 || outcome === "full") {
    return (
      <div className={`${BASE} animate-rise border-full/40 bg-full/10 text-full`}>
        Section is full
        <span className="mt-1 block text-caption font-normal text-muted">
          The server refused the claim; no seat was taken.
        </span>
        <Link href="/" className="mt-1 block text-caption font-normal text-accent hover:underline">
          Find another section →
        </Link>
      </div>
    );
  }

  if (outcome === "paused") {
    return (
      <div className={`${BASE} border-paused/40 bg-paused/10 text-paused`}>
        Registration paused
        <span className="mt-1 block text-caption font-normal text-muted">
          The seat gate cannot answer, and this deployment stops rather than guess.
        </span>
        <button
          type="button"
          onClick={claim}
          disabled={pending}
          className="mt-2.5 h-8 w-full rounded-[3px] border border-paused/40 px-2 text-caption text-paused hover:bg-paused/10"
        >
          {pending ? "Retrying…" : "Retry claim"}
        </button>
      </div>
    );
  }

  if (outcome === "denied") {
    return (
      <div className={`${BASE} border-line bg-surface-2 text-muted`}>
        Students only
        <span className="mt-1 block text-caption font-normal">
          Only student accounts can hold a seat.
        </span>
      </div>
    );
  }

  if (outcome === "error") {
    return (
      <div className={`${BASE} border-full/40 bg-full/10 text-full`}>
        The claim did not complete
        <span className="mt-1 block text-caption font-normal text-muted">
          Nothing was registered. Retrying reuses the same idempotency key.
        </span>
        <button
          type="button"
          onClick={claim}
          disabled={pending}
          className="mt-2.5 h-8 w-full rounded-[3px] border border-full/40 px-2 text-caption text-full hover:bg-full/10"
        >
          {pending ? "Retrying…" : "Retry claim"}
        </button>
      </div>
    );
  }

  if (clashes.length > 0) {
    return (
      <div className={`${BASE} border-low/40 bg-low/10 text-low`}>
        Clashes with {clashes.join(", ")}
        <span className="mt-1 block text-caption font-normal text-muted">
          Overlaps a section you already hold. The server would accept it; your week would
          be wrong.
        </span>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={claim}
      disabled={pending}
      className={`${BASE} bg-accent text-bg hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60`}
    >
      {pending ? "Claiming…" : `Claim a seat · ${seatLeft} left`}
    </button>
  );
}
