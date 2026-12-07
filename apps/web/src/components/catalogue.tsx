"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiFetch, ApiError, postJson } from "@/lib/api";
import { courseHue, creditsOf, departmentOf, seatState } from "@/lib/catalogue";
import type { SeatState } from "@/lib/catalogue";
import { conflictsWith, weekOrder } from "@/lib/schedule";
import type { ClaimResult, Section, Term } from "@/lib/types";
import { SeatRoom } from "./seat-room";
import { WeekGrid } from "./week-grid";

type Outcome =
  | { kind: "full" }
  | { kind: "paused" }
  | { kind: "denied" }
  | { kind: "error"; message: string };

type Sort = "availability" | "code" | "credits";

const SEAT_TONE: Record<SeatState, string> = {
  avail: "text-fg",
  low: "text-low",
  full: "text-full",
};

const CREDITS_CEILING = 21;

interface Group {
  key: string;
  course: Section["course"];
  sections: Section[];
  available: number;
  capacity: number;
  hot: boolean;
}

function pct(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  return `${Math.min(100, Math.max(0, (part / whole) * 100))}%`;
}

/**
 * A section's fill, not its emptiness. The strip fills as the section fills — the same
 * direction as a queue, and the opposite of a fuel gauge that would make a nearly full
 * section look healthy.
 */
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
  const [hovered, setHovered] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState(() => Date.now());
  const [secondsAgo, setSecondsAgo] = useState(0);
  const [pollFailed, setPollFailed] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  /** The section whose claim just landed; drives the row wash and the cell flip. */
  const [justClaimed, setJustClaimed] = useState<string | null>(null);

  const searchRef = useRef<HTMLInputElement>(null);
  /** One idempotency key per (section, attempt): a retry must not book twice. */
  const keys = useRef(new Map<string, string>());
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = useCallback((id: string) => {
    setJustClaimed(id);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setJustClaimed(null), 1400);
  }, []);

  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
  }, []);

  const registeredIds = useMemo(
    () => new Set(registered.map((s) => s.id)),
    [registered],
  );

  const departments = useMemo(
    () => [...new Set(sections.map(departmentOf))].sort(),
    [sections],
  );

  const courseCount = useMemo(
    () => new Set(sections.map((s) => s.course.code)).size,
    [sections],
  );

  const totals = useMemo(
    () => ({
      free: sections.reduce((sum, s) => sum + s.available, 0),
      capacity: sections.reduce((sum, s) => sum + s.capacity, 0),
      hot: sections.filter((s) => s.hot).length,
      full: sections.filter((s) => s.available <= 0).length,
    }),
    [sections],
  );

  /**
   * The room the page leads with: the tightest section that still has a seat. A full room
   * is a dead end — it says the product has run out of product — so the featured plan is
   * always one a student could still join. It re-picks itself as counts move.
   */
  const featured = useMemo(() => {
    const pool = sections.filter((s) => s.available > 0);
    const pick = [...(pool.length ? pool : sections)];
    pick.sort(
      (a, b) =>
        (b.capacity - b.available) / Math.max(1, b.capacity) -
          (a.capacity - a.available) / Math.max(1, a.capacity) ||
        a.available - b.available ||
        a.course.code.localeCompare(b.course.code),
    );
    return pick[0] ?? null;
  }, [sections]);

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
   * Courses, not sections, are the unit a student thinks in. Sorting happens on the flat
   * list first, so grouping cannot disturb the chosen order: the map just folds adjacent
   * rows of the same course together.
   */
  const groups = useMemo(() => {
    const map = new Map<string, Group>();
    for (const section of rows) {
      const key = section.course.code;
      const group = map.get(key);
      if (group) {
        group.sections.push(section);
        group.available += section.available;
        group.capacity += section.capacity;
        group.hot = group.hot || Boolean(section.hot);
      } else {
        map.set(key, {
          key,
          course: section.course,
          sections: [section],
          available: section.available,
          capacity: section.capacity,
          hot: Boolean(section.hot),
        });
      }
    }
    return [...map.values()];
  }, [rows]);

  const flatIndex = useMemo(
    () => new Map(rows.map((section, index) => [section.id, index])),
    [rows],
  );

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
    const map = new Map<string, string>();
    for (const list of byCourse.values()) {
      list
        .sort((a, b) => weekOrder(a) - weekOrder(b) || a.id.localeCompare(b.id))
        .forEach((section, index) => map.set(section.id, `L${String(index + 1).padStart(2, "0")}`));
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

  // Keyboard selection must stay on screen even when the list is longer than the window.
  useEffect(() => {
    if (active === null) return;
    document
      .querySelector<HTMLElement>(`[data-row="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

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
        flash(section.id);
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
    [pending, registeredIds, term, signedIn, router, refresh, flash],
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
      if (event.key === "Escape") {
        setActive(null);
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

  // The week panel doubles as a preview: pointing at a section draws it where it would
  // land, so a clash is visible before the button is pressed rather than after.
  const preview = useMemo(() => {
    const id = hovered ?? (active !== null ? rows[active]?.id : null);
    if (!id) return null;
    const section = sections.find((s) => s.id === id);
    if (!section || registeredIds.has(section.id)) return null;
    return section;
  }, [hovered, active, rows, sections, registeredIds]);

  const previewClash = useMemo(
    () => (preview ? conflictsWith(preview, registered).length > 0 : false),
    [preview, registered],
  );

  const credits = creditsOf(registered);
  const overCeiling = credits > CREDITS_CEILING;

  return (
    <>
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_336px]">
        <section aria-labelledby="catalogue-heading" className="min-w-0">
          {/* Masthead: the claim, then the room that proves it. The room is picked from the
              data — the tightest section that still has a seat — so the page leads with the
              hardest seat in the catalogue rather than with a decoration. */}
          <header className="flex flex-wrap items-start justify-between gap-x-10 gap-y-6 border-b border-line pb-5">
            <div className="min-w-0 max-w-[52ch] flex-1 basis-[24rem]">
              <p className="label flex flex-wrap items-center gap-x-2">
                <span>{term ? term.name : "Catalogue"}</span>
                <span aria-hidden>·</span>
                <span className={term?.state === "open" ? "text-avail" : "text-muted"}>
                  {term ? term.state : "no term"}
                </span>
              </p>
              <h1 id="catalogue-heading" className="mt-3 text-display font-medium">
                One seat, one student.
              </h1>
              <p className="mt-2.5 max-w-[46ch] text-body leading-relaxed text-muted">
                Every claim is decided once, at the server. Each section is the room it is
                taught in — filled seats are gone, and the bright ones are yours to take.
              </p>

              {/* The legend earns its space: without it a course band and a seat count
                  look like two arbitrary colours instead of two different questions. */}
              <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2">
                <span className="flex items-center gap-2">
                  <span className="flex gap-[3px]">
                    {[1, 2, 3, 4, 5].map((hue) => (
                      <span key={hue} data-hue={hue} className="swatch" aria-hidden />
                    ))}
                  </span>
                  <span className="label">the course</span>
                </span>
                <span className="flex items-center gap-2">
                  <span className="flex gap-[3px]">
                    <span className="swatch" style={{ background: "var(--avail)" }} aria-hidden />
                    <span className="swatch" style={{ background: "var(--low)" }} aria-hidden />
                    <span className="swatch" style={{ background: "var(--full)" }} aria-hidden />
                  </span>
                  <span className="label">the seats</span>
                </span>
                <span className="flex items-center gap-2">
                  <span
                    className="inline-block h-[7px] w-[7px] rounded-full"
                    style={{ background: "var(--avail)" }}
                    aria-hidden
                  />
                  <span
                    className="inline-block h-[7px] w-[7px] rounded-full"
                    style={{ background: "var(--line-strong)" }}
                    aria-hidden
                  />
                  <span className="label">free / taken</span>
                </span>
              </div>

              <dl className="mt-6 flex flex-wrap gap-x-8 gap-y-4 border-t border-line pt-4">
                <div>
                  <dt className="label">Seats free</dt>
                  <dd className="num mt-1.5 text-head leading-none">
                    {totals.free.toLocaleString("en-GB")}
                    <span className="text-lead text-muted">
                      /{totals.capacity.toLocaleString("en-GB")}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt className="label">High demand</dt>
                  <dd className={`num mt-1.5 text-head leading-none ${totals.hot ? "text-low" : "text-muted"}`}>
                    {totals.hot}
                  </dd>
                </div>
                <div>
                  <dt className="label">Full</dt>
                  <dd className={`num mt-1.5 text-head leading-none ${totals.full ? "text-full" : "text-muted"}`}>
                    {totals.full}
                  </dd>
                </div>
                <div className="ml-auto self-end">
                  <p className="text-micro uppercase tracking-[0.13em] text-muted">
                    {reachable
                      ? `${sections.length} sections · ${courseCount} courses`
                      : "the API did not answer — retrying"}
                  </p>
                </div>
              </dl>
            </div>

            {featured && <FeaturedRoom section={featured} />}
          </header>

          <div className="sticky top-0 z-20 -mx-4 mt-5 border-b border-line bg-bg/90 px-4 py-2.5 backdrop-blur lg:top-14 lg:-mx-6 lg:px-6">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-0 basis-full sm:basis-0 sm:flex-1">
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search code, title, instructor, room"
                  aria-label="Search sections"
                  className="h-10 w-full rounded-[3px] border border-line bg-surface pl-3 pr-9 text-body text-fg outline-none placeholder:text-muted focus:border-accent/60 sm:max-w-sm"
                />
                <kbd className="num pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded-[2px] border border-line px-1.5 py-0.5 text-micro text-muted">
                  /
                </kbd>
              </div>

              <select
                value={department}
                onChange={(e) => setDepartment(e.target.value)}
                aria-label="Filter by department"
                className="h-10 min-w-0 flex-none rounded-[3px] border border-line bg-surface px-2 text-body text-fg outline-none focus:border-accent/60"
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
                className="h-10 min-w-0 flex-none rounded-[3px] border border-line bg-surface px-2 text-body text-fg outline-none focus:border-accent/60"
              >
                <option value="code">Course code</option>
                <option value="availability">Most seats</option>
                <option value="credits">Credits</option>
              </select>

              <label className="flex h-10 cursor-pointer items-center gap-2 rounded-[3px] border border-line px-2.5 text-body text-muted transition-colors has-checked:border-line-strong has-checked:text-fg">
                <input
                  type="checkbox"
                  checked={hideFull}
                  onChange={(e) => setHideFull(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                Hide full
              </label>

              <div className="num ml-auto hidden items-center gap-2 text-caption sm:flex">
                <span className={pollFailed ? "text-low" : "text-muted"}>
                  {pollFailed ? "stale" : `updated ${secondsAgo}s ago`}
                </span>
                <span className="text-muted" aria-hidden>
                  ·
                </span>
                <span className="text-fg">
                  {rows.length}
                  <span className="text-muted">/{sections.length}</span>
                </span>
              </div>
            </div>
          </div>

          <div className="mt-3 overflow-hidden rounded-[4px] border border-line bg-surface">
            <div className="label hidden grid-cols-[56px_minmax(0,1fr)_196px_104px] gap-x-3 border-b border-line px-3.5 py-2 md:grid">
              <span>#</span>
              <span>Section</span>
              <span className="text-right">Seats free</span>
              <span className="text-right">Action</span>
            </div>

            {groups.map((group, groupIndex) => {
              const free = seatState(group.available);
              return (
                <section
                  key={group.key}
                  aria-label={`${group.course.code} ${group.course.title}`}
                  className={groupIndex === 0 ? "" : "border-t border-line"}
                >
                  {/* Course band: identity and aggregate, so five sections of one course
                      read as one choice with five times, not five unrelated rows. The hue
                      is the course's identity colour — a wash and a rule, never a solid,
                      so it cannot be mistaken for a statement about seats. */}
                  <div
                    data-hue={courseHue(group.course.code)}
                    className="relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 border-t border-line hue-wash px-3.5 py-3 first:border-t-0"
                  >
                    <span aria-hidden className="hue-rule absolute inset-y-0 left-0 w-[3px]" />
                    <span className="num text-head font-medium leading-none hue-ink">
                      {group.course.code}
                    </span>

                    <div className="min-w-0">
                      <div className="flex flex-wrap items-baseline gap-x-2">
                        <span className="truncate text-lead leading-tight text-fg">
                          {group.course.title}
                        </span>
                        {group.hot && (
                          <span
                            className="label shrink-0 text-low"
                            title="High-demand section (the seeded 80/20 skew)"
                          >
                            hot
                          </span>
                        )}
                      </div>
                      <p className="label mt-1.5 truncate">
                        {group.course.department} · {group.course.credits} cr
                        <span className="hidden sm:inline">
                          {" "}
                          · {group.sections.length} section
                          {group.sections.length === 1 ? "" : "s"}
                        </span>
                      </p>
                    </div>

                    <div className="flex items-baseline gap-2">
                      <span className={`num text-lead leading-none ${SEAT_TONE[free]}`}>
                        {group.available}
                      </span>
                      <span className="num text-micro text-muted">/{group.capacity} free</span>
                    </div>
                  </div>

                  <ul className="last:border-b-0">
                    {group.sections.map((section) => {
                      const index = flatIndex.get(section.id) ?? 0;
                      const conflicts = conflictsWith(section, registered);
                      const outcome = outcomes[section.id];
                      const isRegistered = registeredIds.has(section.id);
                      const seats = seatState(section.available);
                      const isPending = pending === section.id;
                      const isActive = active === index;
                      const isHovered = hovered === section.id;
                      const label = ordinals.get(section.id) ?? "L??";
                      // The status edge is the row's only coloured ornament, and only when
                      // there is something to say: amber for few seats, red for none, green
                      // for a seat you hold. A healthy row has no edge at all.
                      const edge = isRegistered
                        ? "bg-avail"
                        : seats === "full"
                          ? "bg-full"
                          : seats === "low"
                            ? "bg-low"
                            : "bg-transparent";

                      return (
                        <li
                          key={section.id}
                          data-row={index}
                          data-hue={courseHue(section.course.code)}
                          onMouseEnter={() => setHovered(section.id)}
                          onMouseLeave={() => setHovered((id) => (id === section.id ? null : id))}
                          aria-current={isActive ? "true" : undefined}
                          className={`cat-row relative border-t border-line/60 py-2 pl-3.5 pr-3 transition-colors first:border-t-0 ${
                            justClaimed === section.id
                              ? "row-claimed"
                              : isActive
                                ? "bg-surface-2"
                                : isHovered
                                  ? "bg-surface-2/60"
                                  : ""
                          }`}
                        >
                          <span
                            aria-hidden
                            className={`absolute inset-y-0 left-0 w-[2px] ${edge}`}
                          />

                          <Link href={`/sections/${section.id}`} className="c-idx group block">
                            <span className="num block text-micro leading-tight hue-ink">
                              {section.course.code}
                            </span>
                            <span
                              className={`num block text-body leading-tight group-hover:text-accent ${
                                isActive ? "text-accent" : "text-fg"
                              }`}
                            >
                              {label}
                            </span>
                          </Link>

                          <div className="c-sec">
                            <div className="flex items-baseline gap-x-1.5">
                              <span className="num whitespace-nowrap text-body text-fg">
                                {(section.schedule.days ?? []).join("/")}{" "}
                                {section.schedule.start && section.schedule.end
                                  ? `${section.schedule.start}–${section.schedule.end}`
                                  : ""}
                              </span>
                              {section.schedule.room && (
                                <span className="num hidden shrink-0 text-caption text-muted sm:inline">
                                  · {section.schedule.room}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-caption leading-tight text-muted">
                              <span className="min-w-0 truncate">{section.instructor}</span>
                              {conflicts.length > 0 && (
                                <span className="shrink-0 text-low">
                                  clash · {conflicts.map((c) => c.course.code).join(", ")}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="c-seats flex items-center justify-end gap-3">
                            <SeatRoom
                              size="row"
                              available={section.available}
                              capacity={section.capacity}
                              flash={justClaimed === section.id}
                            />
                            <span className={`num shrink-0 text-right text-body ${SEAT_TONE[seats]}`}>
                              {section.available}
                              <span className="block text-caption leading-tight text-muted">
                                of {section.capacity}
                              </span>
                            </span>
                          </div>

                          <div className="c-act flex justify-end">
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
                  </ul>
                </section>
              );
            })}

            {rows.length === 0 && (
              <div className="px-3 py-16 text-center">
                <p className="text-body text-fg">No sections match these filters.</p>
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    setDepartment("all");
                    setHideFull(false);
                  }}
                  className="mt-2 text-caption text-accent hover:underline"
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>

          <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-caption text-muted">
            <span className="flex items-center gap-1">
              <kbd className="num rounded-[2px] border border-line px-1">j</kbd>
              <kbd className="num rounded-[2px] border border-line px-1">k</kbd> move
            </span>
            <span className="flex items-center gap-1">
              <kbd className="num rounded-[2px] border border-line px-1">↵</kbd> claim
            </span>
            <span className="hidden sm:inline">point at a section to preview it on your week</span>
          </p>

          <p aria-live="polite" className="sr-only">
            {announcement}
          </p>
        </section>

        <aside className="hidden lg:block">
          <div className="sticky top-20 space-y-3">
            <WeekGrid
              sections={registered}
              preview={preview}
              previewClash={previewClash}
            />

            <div className="panel px-3.5 py-3">
              <div className="flex items-baseline justify-between">
                <span className="label">Credits</span>
                <span className={`num text-body ${overCeiling ? "text-low" : "text-fg"}`}>
                  {credits}
                  <span className="text-muted">/{CREDITS_CEILING}</span>
                </span>
              </div>
              <span className="meter mt-2 block h-[3px]">
                <span
                  className={overCeiling ? "bg-low" : "bg-fg/35"}
                  style={{ width: pct(credits, CREDITS_CEILING) }}
                />
              </span>
              {overCeiling && (
                <p className="mt-2 text-caption leading-relaxed text-low">
                  Above a typical full load. Registration is not blocked — the rule is
                  advisory.
                </p>
              )}
              <Link
                href="/schedule"
                className="mt-3 flex items-center justify-between border-t border-line pt-2.5 text-caption text-muted transition-colors hover:text-fg"
              >
                <span>Open my week</span>
                <span aria-hidden>→</span>
              </Link>
            </div>
          </div>
        </aside>
      </div>
    </>
  );
}

/**
 * The featured room: the tightest section that still has a seat, drawn at full scale.
 *
 * It exists because the catalogue's argument is geometric. Three numbers in a masthead say
 * "13,454 seats free" and nothing else; a room with one bright dot left says the thing the
 * product is actually about. It is picked from live data rather than hard-coded, so it
 * degrades honestly when the term is quiet.
 */
function FeaturedRoom({ section }: { section: Section }) {
  const seats = seatState(section.available);
  const time =
    section.schedule.start && section.schedule.end
      ? `${section.schedule.start}–${section.schedule.end}`
      : "";

  return (
    <aside
      data-hue={courseHue(section.course.code)}
      aria-label={`Tightest room: ${section.course.code}`}
      className="panel w-full shrink-0 overflow-hidden px-3.5 pb-3 pt-3 sm:w-[348px]"
    >
      <div className="flex items-baseline justify-between gap-3">
        <p className="num text-micro leading-tight text-muted">
          <span className="hue-ink">{section.course.code}</span>{" "}
          <span className="text-fg">{section.schedule.room ?? "room tbc"}</span>
        </p>
        <p className="label">{section.capacity} seats</p>
      </div>

      <div className="mt-4 flex justify-center">
        <SeatRoom size="hero" available={section.available} capacity={section.capacity} />
      </div>

      <div className="mt-4 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-line pt-2.5">
        <p className="num text-micro uppercase tracking-[0.13em] text-muted">
          {section.course.title}
        </p>
        <p className={`num text-caption ${SEAT_TONE[seats]}`}>{section.available} left</p>
      </div>
      {time && (
        <p className="num mt-1 text-micro uppercase tracking-[0.13em] text-muted">{time}</p>
      )}
    </aside>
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
    "inline-flex h-8 w-24 items-center justify-center rounded-[3px] border px-2 text-caption font-medium transition-colors disabled:cursor-not-allowed";

  if (registered) {
    return (
      <span className={`${base} animate-rise border-avail/35 bg-avail/10 text-avail`}>
        <span aria-hidden className="mr-1 text-[10px] leading-none">
          ✓
        </span>
        Registered
      </span>
    );
  }

  if (!signedIn) {
    return (
      <Link
        href="/login?next=%2F"
        className={`${base} border-line bg-surface-2 text-fg hover:border-line-strong`}
      >
        Sign in
      </Link>
    );
  }

  if (!open) {
    return (
      <span className={`${base} border-line bg-surface-2 text-muted`}>Closed</span>
    );
  }

  if (section.available <= 0 || outcome?.kind === "full") {
    return (
      <span className={`${base} animate-rise border-full/35 bg-full/10 text-full`}>Full</span>
    );
  }

  if (outcome?.kind === "paused") {
    return (
      <span
        className={`${base} border-paused/35 bg-paused/10 text-paused`}
        title="The Redis seat gate cannot answer, and this deployment is configured to stop rather than guess."
      >
        Paused
      </span>
    );
  }

  if (outcome?.kind === "denied") {
    return (
      <span className={`${base} border-line bg-surface-2 text-muted`}>Students</span>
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
      className={`${base} border-accent/40 text-accent hover:border-accent hover:bg-accent/10`}
    >
      {pending ? "Claiming" : "Claim"}
    </button>
  );
}
