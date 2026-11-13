import Link from "next/link";
import { notFound } from "next/navigation";
import { SectionClaim } from "@/components/section-claim";
import { Unreachable } from "@/components/unreachable";
import { currentTerm, seatState, type Health } from "@/lib/catalogue";
import { conflictsWith } from "@/lib/schedule";
import {
  authedServerFetch,
  getSession,
  serverFetch,
  serverFetchStatus,
} from "@/lib/session";
import type { Registration, Section, Term } from "@/lib/types";

const SEAT_TONE = {
  avail: "text-fg",
  low: "text-low",
  full: "text-full",
} as const;

const SEAT_FILL = {
  avail: "bg-avail/55",
  low: "bg-low",
  full: "bg-full",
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
    <div className="mx-auto max-w-[1080px] space-y-6">
      <nav aria-label="Breadcrumb" className="text-caption text-muted">
        <Link href="/" className="hover:text-fg">
          Catalogue
        </Link>
        <span className="mx-1.5" aria-hidden>
          /
        </span>
        <span className="num text-fg">{section.course.code}</span>
      </nav>

      <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-b border-line pb-5">
        <div className="min-w-0">
          <p className="label flex flex-wrap items-center gap-x-2">
            <span>{section.course.department}</span>
            <span aria-hidden>·</span>
            <span className="num">{section.course.credits} credits</span>
            {section.hot && (
              <>
                <span aria-hidden>·</span>
                <span className="text-low">high demand</span>
              </>
            )}
          </p>
          <h1 className="num mt-2 text-display font-medium">
            {section.course.code}
          </h1>
          <p className="mt-2 text-lead leading-snug text-fg">{section.course.title}</p>
          <p className="mt-1 text-body text-muted">{section.instructor}</p>
        </div>

        <div className="shrink-0 text-right">
          <p className={`num text-display leading-none ${SEAT_TONE[seats]}`}>
            {section.available}
          </p>
          <p className="label mt-2">of {section.capacity} seats free</p>
        </div>
      </header>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-5">
          <section aria-labelledby="seats-heading" className="panel p-4">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 id="seats-heading" className="label">
                Seats
              </h2>
              <span className="num text-caption text-muted">
                {section.seatsBooked} taken · {section.available} free
              </span>
            </div>

            <div className="mt-3 grid gap-5 sm:grid-cols-[minmax(0,1fr)_144px]">
              <div className="flex flex-col">
                <div
                  role="img"
                  aria-label={`${section.seatsBooked} of ${section.capacity} seats taken`}
                  className="grid max-w-[380px] grid-cols-[repeat(auto-fill,minmax(10px,1fr))] gap-1"
                >
                  {Array.from({ length: cells }, (_, i) => (
                    <span
                      key={i}
                      className={`h-[10px] w-[10px] rounded-[1px] border ${
                        i < bookedShown
                          ? "border-fg/25 bg-fg/30"
                          : "border-avail/45 bg-avail/15"
                      }`}
                    />
                  ))}
                </div>

                <div className="mt-auto flex flex-wrap items-center gap-4 border-t border-line pt-2.5">
                  <span className="flex items-center gap-1.5 text-micro uppercase tracking-[0.13em] text-muted">
                    <span className="h-[10px] w-[10px] rounded-[1px] border border-fg/25 bg-fg/30" />
                    taken
                  </span>
                  <span className="flex items-center gap-1.5 text-micro uppercase tracking-[0.13em] text-muted">
                    <span className="h-[10px] w-[10px] rounded-[1px] border border-avail/45 bg-avail/15" />
                    free
                  </span>
                  {section.capacity > SEAT_MAP_LIMIT && (
                    <span className="ml-auto text-micro uppercase tracking-[0.13em] text-muted">
                      showing the first {SEAT_MAP_LIMIT} of {section.capacity}
                    </span>
                  )}
                </div>
              </div>

              <dl className="flex justify-between gap-4 border-line sm:block sm:divide-y sm:divide-line sm:border-l sm:pl-5 sm:text-right">
                <div className="sm:py-2 sm:first:pt-0 sm:last:pb-0">
                  <dt className="label">Free</dt>
                  <dd className={`num text-head leading-tight ${SEAT_TONE[seats]}`}>
                    {section.available}
                  </dd>
                </div>
                <div className="sm:py-2 sm:first:pt-0 sm:last:pb-0">
                  <dt className="label">Taken</dt>
                  <dd className="num text-head leading-tight">{section.seatsBooked}</dd>
                </div>
                <div className="sm:py-2 sm:first:pt-0 sm:last:pb-0">
                  <dt className="label">Capacity</dt>
                  <dd className="num text-head leading-tight text-muted">
                    {section.capacity}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section aria-labelledby="meets-heading" className="panel p-4">
            <h2 id="meets-heading" className="label">
              Meetings
            </h2>
            <dl className="mt-3 grid grid-cols-3 divide-x divide-line">
              <div className="pr-3">
                <dt className="label">Days</dt>
                <dd className="num mt-1 text-body text-fg">
                  {(section.schedule.days ?? []).join(" · ") || "—"}
                </dd>
              </div>
              <div className="px-3">
                <dt className="label">Time</dt>
                <dd className="num mt-1 text-body text-fg">
                  {section.schedule.start && section.schedule.end
                    ? `${section.schedule.start}–${section.schedule.end}`
                    : "—"}
                </dd>
              </div>
              <div className="pl-3">
                <dt className="label">Room</dt>
                <dd className="num mt-1 text-body text-fg">
                  {section.schedule.room ?? "—"}
                </dd>
              </div>
            </dl>

            {mySections.length > 0 && (
              <p
                className={`mt-3 border-t border-line pt-2.5 text-caption ${
                  clashes.length > 0 ? "text-low" : "text-muted"
                }`}
              >
                {clashes.length > 0
                  ? `Overlaps ${clashes.join(", ")} in your current registration.`
                  : "No overlap with the sections you already hold."}
              </p>
            )}
          </section>
        </div>

        <aside className="lg:sticky lg:top-20 lg:self-start">
          <div className="panel p-4">
            <div className="flex items-baseline justify-between">
              <span className="label">Availability</span>
              <span className={`num text-body ${SEAT_TONE[seats]}`}>
                {section.available}
                <span className="text-caption text-muted">/{section.capacity}</span>
              </span>
            </div>
            <span className="meter mt-2 block h-[4px] bg-line-strong">
              <span
                className={SEAT_FILL[seats]}
                style={{
                  width: `${
                    section.capacity > 0
                      ? Math.min(
                          100,
                          ((section.capacity - section.available) / section.capacity) * 100,
                        )
                      : 0
                  }%`,
                }}
              />
            </span>

            <div className="mt-4 border-t border-line pt-4">
              <SectionClaim
                section={{ id: section.id, available: section.available }}
                registered={registeredHere}
                signedIn={Boolean(user)}
                open={open}
                clashes={clashes}
              />
            </div>

            <p className="mt-3 text-caption leading-relaxed text-muted">
              One seat per student per section. A retried claim carries the same
              idempotency key, so it can never book twice.
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
