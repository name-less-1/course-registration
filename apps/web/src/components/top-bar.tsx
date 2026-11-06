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
      className={`rounded-sm border px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider ${tone}`}
    >
      {state}
    </span>
  );
}

/**
 * The gate's own state, surfaced in the shell rather than buried in a log. This is the
 * difference the project exists to show: a degraded cache is not the same as a full
 * section, and the interface should never let them look alike.
 */
function GatePill({ health }: { health: Health | null }) {
  if (!health) {
    return (
      <span className="num text-[11px] text-full" title="API unreachable">
        api down
      </span>
    );
  }

  const gate = health.gate;
  const label =
    gate === "not-used" || !gate
      ? `${health.strategy ?? "v?"} · no gate`
      : `${health.strategy ?? "v2"} · gate ${gate.state}`;
  const tone =
    gate && gate !== "not-used" && gate.state === "shedding"
      ? "text-paused"
      : gate && gate !== "not-used" && gate.state === "bypassed"
        ? "text-low"
        : health.status === "ok"
          ? "text-avail"
          : "text-low";

  return (
    <span
      className={`num hidden text-[11px] lg:inline ${tone}`}
      title={`mongo ${health.mongo} · redis ${health.redis}`}
    >
      {label}
    </span>
  );
}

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
      <div className="mx-auto flex max-w-[1400px] flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2 sm:h-14 sm:flex-nowrap sm:py-0 lg:px-6">
        <Link href="/" className="flex items-baseline gap-2">
          <span className="text-[15px] font-semibold tracking-tight">
            SeatLock
          </span>
          <span className="num text-[11px] text-muted">P14</span>
        </Link>

        <span className="hidden h-5 w-px bg-line sm:block" />

        <div className="hidden min-w-0 items-center gap-2 text-[12px] text-muted md:flex">
          <span className="truncate">{term?.name ?? "no term"}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{formatClosing(term)}</span>
          <TermChip state={term?.state} />
        </div>

        {/* DOM order keeps nav before the account controls on desktop; on narrow
            screens it moves to its own row instead of being clipped. */}
        <div className="order-last w-full min-w-0 sm:order-none sm:w-auto">
          <NavLinks />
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
