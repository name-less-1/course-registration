import Link from "next/link";
import { notFound } from "next/navigation";
import { SectionClaim } from "@/components/section-claim";
import { Unreachable } from "@/components/unreachable";
import { currentTerm, seatState, type Health } from "@/lib/catalogue";
import { conflictsWith, scheduleLabel } from "@/lib/schedule";
import {
  authedServerFetch,
  getSession,
  serverFetch,
  serverFetchStatus,
} from "@/lib/session";
import type { Registration, Section, Term } from "@/lib/types";

const SEAT_TONE = {
  avail: "text-avail",
  low: "text-low",
  full: "text-full",
} as const;

/**
 * Cells are capped: the API allows a 1000-seat lecture, and 1000 DOM nodes to say "812
 * free" is a worse instrument than the number itself.
 */
const SEAT_MAP_LIMIT = 240;

export default async function SectionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const { status, data: section } = await serverFetchStatus<Section>(
    `/sections/${encodeURIComponent(id)}`,
  );

  // 404 is an answer. Anything else with no data is an outage wearing a 404's clothes.
  if (status === 404) notFound();
  if (!section) {
    const health = await serverFetch<Health>("/health");
    return (
      <Unreachable
        health={health}
        what="This section"
        retryHref={`/sections/${id}`}
      />
    );
  }

  const [user, terms] = await Promise.all([getSession(), serverFetch<Term[]>("/terms")]);
  const [mine, allSections] = user
    ? await Promise.all([
        authedServerFetch<Registration[]>("/registrations/mine"),
        serverFetch<Section[]>("/sections"),
      ])
    : [null, null];

  const term = currentTerm(terms);
  const open = term?.id === String(section.termId) ? term?.state === "open" : false;

  const held = mine ?? [];
  const registeredHere = held.some(
    (registration) => String(registration.sectionId) === section.id,
  );

  // Only the sections on this page's term can clash, so the same source the week grid
  // uses is the right one: the caller's held sections, resolved to real times.
  const byId = new Map((allSections ?? []).map((s) => [s.id, s]));
  const mySections = held
    .map((registration) => byId.get(String(registration.sectionId)))
    .filter((s): s is Section => Boolean(s));
  const clashes = conflictsWith(section, mySections).map((s) => s.course.code);

  const seats = seatState(section.available);
  const cells = Math.min(section.capacity, SEAT_MAP_LIMIT);
  const bookedShown = Math.min(section.seatsBooked, cells);

  return (
    <div className="space-y-6">
      <nav aria-label="Breadcrumb" className="text-[11px] text-muted">
        <Link href="/" className="hover:text-fg">
          Catalogue
        </Link>
        <span className="mx-1.5" aria-hidden>
          /
        </span>
        <span className="num text-fg">{section.course.code}</span>
      </nav>

      <header className="flex flex-wrap items-start justify-between gap-4 border-b border-line pb-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="num text-[22px] font-medium tracking-tight">
              {section.course.code}
            </h1>
            {section.hot && (
              <span className="rounded-sm border border-low/40 px-1.5 py-0.5 text-[10px] uppercase tracking-wider text-low">
                high demand
              </span>
            )}
          </div>
          <p className="mt-1 text-[15px] text-fg">{section.course.title}</p>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 text-[12px] text-muted">
            <span>{section.course.department}</span>
            <span className="num">{section.course.credits} credits</span>
            <span>{section.instructor}</span>
          </p>
        </div>

        <div className="text-right">
          <p className={`num text-[26px] leading-none ${SEAT_TONE[seats]}`}>
            {section.available}
          </p>
          <p className="mt-1 text-[11px] uppercase tracking-wider text-muted">
            of {section.capacity} free
          </p>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-6">
          <section
            aria-labelledby="seats-heading"
            className="rounded-md border border-line bg-surface p-4"
          >
            <div className="mb-3 flex items-baseline justify-between">
              <h2 id="seats-heading" className="text-[12px] font-medium uppercase tracking-wider text-muted">
                Seats
              </h2>
              <span className="num text-[11px] text-muted">
                {section.seatsBooked} taken · {section.available} free
              </span>
            </div>

            <div
              role="img"
              aria-label={`${section.seatsBooked} of ${section.capacity} seats taken`}
              className="flex flex-wrap gap-1"
            >
              {Array.from({ length: cells }, (_, i) => (
                <span
                  key={i}
                  className={`h-[11px] w-[11px] rounded-[2px] border ${
                    i < bookedShown
                      ? "border-line-strong bg-line-strong"
                      : "border-avail/40 bg-avail/10"
                  }`}
                />
              ))}
            </div>

            {section.capacity > SEAT_MAP_LIMIT && (
              <p className="mt-2 text-[11px] text-muted">
                Showing the first {SEAT_MAP_LIMIT} of {section.capacity} seats — the count
                above is the whole section.
              </p>
            )}
          </section>

          <section
            aria-labelledby="meets-heading"
            className="rounded-md border border-line bg-surface p-4"
          >
            <h2 id="meets-heading" className="text-[12px] font-medium uppercase tracking-wider text-muted">
              Meetings
            </h2>
            <dl className="mt-3 grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-muted">Days</dt>
                <dd className="num mt-0.5 text-[13px]">
                  {(section.schedule.days ?? []).join(" · ") || "—"}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-muted">Time</dt>
                <dd className="num mt-0.5 text-[13px]">
                  {section.schedule.start && section.schedule.end
                    ? `${section.schedule.start}–${section.schedule.end}`
                    : "—"}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] uppercase tracking-wider text-muted">Room</dt>
                <dd className="num mt-0.5 text-[13px]">
                  {section.schedule.room ?? "—"}
                </dd>
              </div>
            </dl>

            {mySections.length > 0 && (
              <div className="mt-4 border-t border-line pt-3">
                <p className="text-[11px] text-muted">
                  {clashes.length > 0
                    ? `Overlaps ${clashes.join(", ")} in your current registration.`
                    : "No overlap with the sections you already hold."}
                </p>
              </div>
            )}
          </section>
        </div>

        <aside className="lg:sticky lg:top-20 lg:self-start">
          <div className="space-y-3 rounded-md border border-line bg-surface p-4">
            <div className="flex items-baseline justify-between">
              <span className="text-[12px] text-muted">Availability</span>
              <span className={`num text-[13px] ${SEAT_TONE[seats]}`}>
                {section.available}/{section.capacity}
              </span>
            </div>

            <div className="border-t border-line pt-3">
              <SectionClaim
                section={{ id: section.id, available: section.available }}
                registered={registeredHere}
                signedIn={Boolean(user)}
                open={open}
                clashes={clashes}
              />
            </div>

            <p className="text-[11px] leading-relaxed text-muted">
              One seat per student per section. A retried claim carries the same
              idempotency key, so it can never book twice.
            </p>
          </div>

          <p className="num mt-3 text-[11px] text-muted">
            {scheduleLabel(section.schedule)}
          </p>
        </aside>
      </div>
    </div>
  );
}
