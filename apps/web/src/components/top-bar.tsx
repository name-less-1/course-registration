import Link from "next/link";
import { formatClosing, type Health } from "@/lib/catalogue";
import type { Term, User } from "@/lib/types";
import { NavLinks } from "./nav-links";
import { ThemeToggle } from "./theme-toggle";
import { UserMenu } from "./user-menu";

/** A term's window state, as a chip: open is the only one that is green. */
function TermChip({ state }: { state?: Term["state"] }) {
  if (!state) return null;
  const tone =
    state === "open"
      ? "text-avail border-avail/40"
      : state === "upcoming"
        ? "text-low border-low/40"
        : "text-muted border-line";
  return (
    <span
      className={`label shrink-0 rounded-[2px] border px-1.5 py-[3px] ${tone}`}
    >
      {state}
    </span>
  );
}

/**
 * The gate's own state, but only when it is news. A healthy process says nothing — the
 * badge exists for the moment a cache is degraded or a gate is shedding, and it would be
 * noise the other 99% of the time. The full picture lives on /status, which is admin-only.
 */
function GatePill({ health }: { health: Health | null }) {
  if (!health) {
    return (
      <span className="num text-caption text-full" title="API unreachable">
        api down
      </span>
    );
  }

  const gate = health.gate;
  const gated = gate && gate !== "not-used";
  const degraded = health.status !== "ok" || (gated && gate.state !== "active");
  if (!degraded) return null;

  const label = gated
    ? `${health.strategy ?? "v2"} · ${gate.state}`
    : `${health.strategy ?? "v?"} · ${health.status}`;
  const tone = gated && gate.state === "shedding" ? "text-paused" : "text-low";

  return (
    <span
      className={`num hidden text-caption lg:inline ${tone}`}
      title={`mongo ${health.mongo} · redis ${health.redis}`}
    >
      {label}
    </span>
  );
}

/**
 * The shell is a departure board: the term and its window are stacked label-over-value,
 * the navigation is a row of tabs with a hard underline, and the claim path is stated in
 * the footer. It is the same information as before, at a size you can read from a metre
 * away — which is the distance a student is from a lecture-hall screen.
 */
export function TopBar({
  user,
  term,
  health,
}: {
  user: User | null;
  term: Term | null;
  health: Health | null;
}) {
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-bg/85 backdrop-blur">
      <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-4 gap-y-1 px-4 py-2 sm:h-14 sm:flex-nowrap sm:py-0 lg:px-6">
        <Link href="/" className="flex shrink-0 items-center gap-2.5">
          {/* A filled square is the whole logo: a seat, occupied. */}
          <span
            aria-hidden
            className="grid h-6 w-6 shrink-0 place-items-center rounded-[3px] border border-line-strong bg-surface-2"
          >
            <span className="h-1.5 w-1.5 rounded-[1px] bg-avail" />
          </span>
          <span className="font-mono text-caption font-medium uppercase tracking-[0.22em] text-fg">
            Seatlock
          </span>
        </Link>

        <span aria-hidden className="hidden h-6 w-px bg-line sm:block" />

        <div className="hidden min-w-0 items-center gap-4 md:flex">
          <div className="min-w-0">
            <p className="label">Term</p>
            <p className="truncate text-body leading-tight text-fg">
              {term?.name ?? "no term"}
            </p>
          </div>
          <div className="min-w-0">
            <p className="label">Window</p>
            <p className="truncate text-body leading-tight text-muted">
              {formatClosing(term)}
            </p>
          </div>
          <TermChip state={term?.state} />
        </div>

        {/* DOM order keeps nav before the account controls on desktop; on narrow
            screens it moves to its own row instead of being clipped. */}
        <div className="order-last -ml-4 w-full min-w-0 sm:order-none sm:ml-0 sm:w-auto">
          <NavLinks role={user?.role} />
        </div>

        <div className="ml-auto flex items-center gap-2">
          <GatePill health={health} />
          <ThemeToggle />
          <UserMenu user={user} />
        </div>
      </div>
    </header>
  );
}
