"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, ApiError, postJson } from "@/lib/api";
import { creditsOf, departmentOf, seatState } from "@/lib/catalogue";
import { conflictsWith, scheduleLabel, weekOrder } from "@/lib/schedule";
import type { ClaimResult, Section, Term } from "@/lib/types";
import { WeekGrid } from "./week-grid";

type Outcome =
  | { kind: "full" }
  | { kind: "paused" }
  | { kind: "denied" }
  | { kind: "error"; message: string };

type Sort = "availability" | "code" | "credits";

const SEAT_TONE: Record<"avail" | "low" | "full", string> = {
  avail: "text-avail",
  low: "text-low",
  full: "text-full",
};

const CREDITS_CEILING = 21;

export function Catalogue({
  initialSections,
  initialRegistered,
  term,
  signedIn,
  reachable,
  initialQuery = "",
}: {
  initialSections: Section[];
  initialRegistered: Section[];
  term: Term | null;
  signedIn: boolean;
  reachable: boolean;
  initialQuery?: string;
}) {
  const router = useRouter();

  const [sections, setSections] = useState(initialSections);
  const [registered, setRegistered] = useState(initialRegistered);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [pending, setPending] = useState<string | null>(null);
  const [query, setQuery] = useState(initialQuery);
  const [department, setDepartment] = useState("all");
  const [hideFull, setHideFull] = useState(false);
  const [sort, setSort] = useState<Sort>("code");
  const [active, setActive] = useState<number | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  const [secondsAgo, setSecondsAgo] = useState(0);
  const [pollFailed, setPollFailed] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const searchRef = useRef<HTMLInputElement>(null);
  /** One idempotency key per (section, attempt): a retry must not book twice. */
  const keys = useRef(new Map<string, string>());

  const registeredIds = useMemo(
    () => new Set(registered.map((s) => s.id)),
    [registered],
  );

  const departments = useMemo(
    () => [...new Set(sections.map(departmentOf))].sort(),
    [sections],
  );

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = sections.filter((section) => {
      if (hideFull && section.available <= 0) return false;
      if (department !== "all" && departmentOf(section) !== department) return false;
      if (!needle) return true;
      return [section.course.code, section.course.title, section.instructor, section.schedule.room ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });

    const sorted = [...filtered];
    if (sort === "availability") {
      sorted.sort((a, b) => b.available - a.available || a.course.code.localeCompare(b.course.code));
    } else if (sort === "code") {
      sorted.sort(
        (a, b) =>
          a.course.code.localeCompare(b.course.code) ||
          weekOrder(a) - weekOrder(b) ||
          a.id.localeCompare(b.id),
      );
    } else {
      sorted.sort((a, b) => b.course.credits - a.course.credits || a.course.code.localeCompare(b.course.code));
    }
    return sorted;
  }, [sections, query, department, hideFull, sort]);

  /**
   * Section labels. A course has five sections and the API has no section-number field,
   * so "BI245" alone appears five times and looks like a duplicate row. The ordinal is
   * derived from the same week order the timetable uses; it is a label, not an identity.
   */
  const ordinals = useMemo(() => {
    const byCourse = new Map<string, Section[]>();
    for (const section of sections) {
      const list = byCourse.get(section.course.code);
      if (list) list.push(section);
      else byCourse.set(section.course.code, [section]);
    }
    const map = new Map<string, number>();
    for (const list of byCourse.values()) {
      list
        .sort((a, b) => weekOrder(a) - weekOrder(b) || a.id.localeCompare(b.id))
        .forEach((section, index) => map.set(section.id, index + 1));
    }
    return map;
  }, [sections]);

  const refresh = useCallback(async () => {
    try {
      const next = await apiFetch<Section[]>(
        term ? `/sections?termId=${encodeURIComponent(term.id)}` : "/sections",
      );
      setSections(next);
      setUpdatedAt(Date.now());
      setPollFailed(false);
    } catch {
      setPollFailed(true);
    }
  }, [term]);

  // Seat counts are the one thing that changes without us: poll, but never while the tab
  // is hidden — a background tab should not add load to the system being measured.
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const timer = setInterval(
      () => setSecondsAgo(Math.round((Date.now() - updatedAt) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, [updatedAt]);

  const claim = useCallback(
    async (section: Section) => {
      if (!signedIn) {
        router.push(`/login?next=${encodeURIComponent("/")}`);
        return;
      }
      if (pending || registeredIds.has(section.id) || term?.state !== "open") return;

      const key = keys.current.get(section.id) ?? crypto.randomUUID();
      keys.current.set(section.id, key);

      setPending(section.id);
      setOutcomes((prev) => {
        const next = { ...prev };
        delete next[section.id];
        return next;
      });

      try {
        await postJson<ClaimResult>("/registrations", {
          sectionId: section.id,
          idempotencyKey: key,
        });
        keys.current.delete(section.id);
        setRegistered((prev) => [...prev, section]);
        setAnnouncement(`Registered for ${section.course.code}.`);
        await refresh();
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 409) {
            keys.current.delete(section.id);
            setOutcomes((prev) => ({ ...prev, [section.id]: { kind: "full" } }));
            setAnnouncement(`${section.course.code} is full.`);
            await refresh();
            return;
          }
          if (err.status === 503) {
            setOutcomes((prev) => ({ ...prev, [section.id]: { kind: "paused" } }));
            setAnnouncement("Registration is paused: the seat gate is unavailable.");
            return;
          }
          if (err.status === 403) {
            setOutcomes((prev) => ({ ...prev, [section.id]: { kind: "denied" } }));
            setAnnouncement("Only student accounts can claim a seat.");
            return;
          }
          if (err.status === 401) {
            router.push(`/login?next=${encodeURIComponent("/")}`);
            return;
          }
        }
        setOutcomes((prev) => ({
          ...prev,
          [section.id]: { kind: "error", message: "The claim did not complete — try again." },
        }));
        setAnnouncement("The claim did not complete.");
      } finally {
        setPending(null);
      }
    },
    [pending, registeredIds, term, signedIn, router, refresh],
  );

  // Keyboard: "/" to search, j/k to move, Enter to claim. Guarded so typing in a field
  // never triggers navigation.
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      if (target && ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "/") {
        event.preventDefault();
        searchRef.current?.focus();
        return;
      }
      if (event.key === "j" || event.key === "ArrowDown") {
        event.preventDefault();
        setActive((i) => Math.min(rows.length - 1, i === null ? 0 : i + 1));
        return;
      }
      if (event.key === "k" || event.key === "ArrowUp") {
        event.preventDefault();
        setActive((i) => Math.max(0, i === null ? 0 : i - 1));
        return;
      }
      if (event.key === "Enter" && active !== null && rows[active]) {
        event.preventDefault();
        void claim(rows[active]);
      }
    }

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [rows, active, claim]);

  const credits = creditsOf(registered);
  const overCeiling = credits > CREDITS_CEILING;

  return (
    <>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <section aria-labelledby="catalogue-heading" className="min-w-0">
          <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
            <div>
              <h1 id="catalogue-heading" className="text-[15px] font-medium tracking-tight">
                {term ? `${term.name} catalogue` : "Catalogue"}
              </h1>
              <p className="mt-0.5 text-[12px] text-muted">
                {reachable
                  ? `${sections.length} sections · ${departments.length} departments`
                  : "the API did not answer — retrying"}
                {" · "}
                <span className="num">
                  {pollFailed ? "stale" : `updated ${secondsAgo}s ago`}
                </span>
              </p>
            </div>
            <p className="text-[11px] text-muted">
              <kbd className="num rounded-sm border border-line px-1">/</kbd> search ·{" "}
              <kbd className="num rounded-sm border border-line px-1">j</kbd>
              <kbd className="num rounded-sm border border-line px-1">k</kbd> move ·{" "}
              <kbd className="num rounded-sm border border-line px-1">↵</kbd> claim
            </p>
          </div>

          <div className="mb-2 flex flex-wrap items-center gap-2 rounded-md border border-line bg-surface p-2">
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search code, title, instructor, room"
              aria-label="Search sections"
              className="min-w-0 basis-full rounded-sm border border-line bg-surface-2 px-2.5 py-1.5 text-[13px] text-fg outline-none placeholder:text-muted focus:border-accent sm:basis-0 sm:flex-1"
            />
            <select
              value={department}
              onChange={(e) => setDepartment(e.target.value)}
              aria-label="Filter by department"
              className="min-w-0 flex-1 rounded-sm border border-line bg-surface-2 px-2 py-1.5 text-[12px] text-fg sm:flex-none"
            >
              <option value="all">All departments</option>
              {departments.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as Sort)}
              aria-label="Sort sections"
              className="min-w-0 flex-1 rounded-sm border border-line bg-surface-2 px-2 py-1.5 text-[12px] text-fg sm:flex-none"
            >
              <option value="code">Course code</option>
              <option value="availability">Most seats</option>
              <option value="credits">Credits</option>
            </select>
            <label className="flex cursor-pointer items-center gap-1.5 text-[12px] text-muted">
              <input
                type="checkbox"
                checked={hideFull}
                onChange={(e) => setHideFull(e.target.checked)}
                className="h-3.5 w-3.5 accent-[var(--accent)]"
              />
              Hide full
            </label>
            <span className="num ml-auto text-[11px] text-muted">
              {rows.length}/{sections.length}
            </span>
          </div>

          <ul className="overflow-hidden rounded-md border border-line bg-surface">
            <li className="hidden grid-cols-[70px_minmax(0,1fr)_86px_104px] items-center gap-3 border-b border-line bg-surface-2 px-3 py-1.5 text-[10px] uppercase tracking-wider text-muted md:grid">
              <span>Code</span>
              <span>Section</span>
              <span className="text-right">Seats</span>
              <span className="text-right">Action</span>
            </li>

            {rows.map((section, index) => {
              const conflicts = conflictsWith(section, registered);
              const outcome = outcomes[section.id];
              const isRegistered = registeredIds.has(section.id);
              const seats = seatState(section.available);
              const isPending = pending === section.id;
              const isActive = active === index;
              const ordinal = ordinals.get(section.id) ?? 0;

              return (
                <li
                  key={section.id}
                  className={`grid grid-cols-[52px_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b border-line px-3 py-2 transition-colors last:border-b-0 md:grid-cols-[70px_minmax(0,1fr)_86px_104px] ${
                    isActive ? "bg-surface-2" : "hover:bg-surface-2/60"
                  }`}
                  aria-current={isActive ? "true" : undefined}
                >
                  <Link
                    href={`/sections/${section.id}`}
                    className="num text-[12px] font-medium text-accent hover:underline"
                  >
                    {section.course.code}
                    {ordinal > 0 && (
                      <span className="block text-[10px] font-normal text-muted">
                        L{String(ordinal).padStart(2, "0")}
                      </span>
                    )}
                  </Link>

                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <Link
                        href={`/sections/${section.id}`}
                        className="truncate text-[13px] text-fg hover:underline"
                      >
                        {section.course.title}
                      </Link>
                      {section.hot && (
                        <span
                          className="shrink-0 rounded-sm border border-low/40 px-1 text-[9px] uppercase tracking-wider text-low"
                          title="High-demand section (the seeded 80/20 skew)"
                        >
                          hot
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[11px] text-muted">
                      <span className="truncate">{section.instructor}</span>
                      <span className="num truncate">{scheduleLabel(section.schedule)}</span>
                      <span className="num">{section.course.credits} cr</span>
                      <span className={`num md:hidden ${SEAT_TONE[seats]}`}>
                        {section.available}/{section.capacity}
                      </span>
                      {conflicts.length > 0 && (
                        <span className="text-low">
                          clashes with {conflicts.map((c) => c.course.code).join(", ")}
                        </span>
                      )}
                    </div>
                  </div>

                  <div
                    className={`num hidden text-right text-[12px] md:block ${SEAT_TONE[seats]}`}
                  >
                    {section.available}
                    <span className="text-muted">/{section.capacity}</span>
                  </div>

                  <div className="flex justify-end">
                    <ClaimButton
                      section={section}
                      outcome={outcome}
                      registered={isRegistered}
                      pending={isPending}
                      signedIn={signedIn}
                      open={term?.state === "open"}
                      clashes={conflicts.length > 0}
                      onClaim={() => void claim(section)}
                    />
                  </div>
                </li>
              );
            })}

            {rows.length === 0 && (
              <li className="px-3 py-12 text-center">
                <p className="text-[13px] text-fg">No sections match these filters.</p>
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setDepartment("all");
                    setHideFull(false);
                  }}
                  className="mt-2 text-[12px] text-accent hover:underline"
                >
                  Clear filters
                </button>
              </li>
            )}
          </ul>

          <p aria-live="polite" className="sr-only">
            {announcement}
          </p>
        </section>

        <aside className="hidden lg:block">
          <div className="sticky top-20 space-y-4">
            <WeekGrid sections={registered} />
            <div className="rounded-md border border-line bg-surface p-3">
              <div className="flex items-baseline justify-between">
                <span className="text-[12px] text-muted">Credits</span>
                <span className={`num text-[13px] ${overCeiling ? "text-low" : "text-fg"}`}>
                  {credits}/{CREDITS_CEILING}
                </span>
              </div>
              {overCeiling && (
                <p className="mt-1 text-[11px] text-low">
                  Above a typical full load. Registration is not blocked — the rule is
                  advisory.
                </p>
              )}
              <Link
                href="/schedule"
                className="mt-3 inline-block text-[12px] text-accent hover:underline"
              >
                Open my week →
              </Link>
            </div>
          </div>
        </aside>
      </div>
    </>
  );
}

function ClaimButton({
  section,
  outcome,
  registered,
  pending,
  signedIn,
  open,
  clashes,
  onClaim,
}: {
  section: Section;
  outcome?: Outcome;
  registered: boolean;
  pending: boolean;
  signedIn: boolean;
  open: boolean;
  clashes: boolean;
  onClaim: () => void;
}) {
  const base =
    "w-[104px] rounded-sm border px-2 py-1 text-[11px] font-medium transition-colors disabled:cursor-not-allowed";

  if (registered) {
    return (
      <span className={`${base} border-avail/40 bg-avail/10 text-center text-avail`}>
        Registered
      </span>
    );
  }

  if (!signedIn) {
    return (
      <Link
        href="/login"
        className={`${base} border-line bg-surface-2 text-center text-fg hover:border-line-strong`}
      >
        Sign in
      </Link>
    );
  }

  if (!open) {
    return (
      <span className={`${base} border-line bg-surface-2 text-center text-muted`}>
        Closed
      </span>
    );
  }

  if (section.available <= 0 || outcome?.kind === "full") {
    return (
      <span className={`${base} border-full/40 bg-full/10 text-center text-full`}>
        Full
      </span>
    );
  }

  if (outcome?.kind === "paused") {
    return (
      <span
        className={`${base} border-paused/40 bg-paused/10 text-center text-paused`}
        title="The Redis seat gate cannot answer, and this deployment is configured to stop rather than guess."
      >
        Paused
      </span>
    );
  }

  if (outcome?.kind === "denied") {
    return (
      <span className={`${base} border-line bg-surface-2 text-center text-muted`}>
        Students only
      </span>
    );
  }

  if (outcome?.kind === "error") {
    return (
      <button type="button" onClick={onClaim} className={`${base} border-full/40 text-full`}>
        Retry
      </button>
    );
  }

  if (clashes) {
    return (
      <button
        type="button"
        disabled
        title="This section overlaps a section you already hold."
        className={`${base} border-line bg-surface-2 text-muted`}
      >
        Clash
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={onClaim}
      disabled={pending}
      className={`${base} border-accent/50 bg-accent/10 text-accent hover:bg-accent/20`}
    >
      {pending ? "Claiming…" : "Claim"}
    </button>
  );
}
