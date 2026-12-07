import Link from "next/link";
import { notFound } from "next/navigation";
import { SeatRoom } from "@/components/seat-room";
import { SectionClaim } from "@/components/section-claim";
import { Unreachable } from "@/components/unreachable";
import { courseHue, currentTerm, seatState, type Health } from "@/lib/catalogue";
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

/**
 * The plan is capped: the API allows a 1000-seat lecture, and 1000 dots to say "812 free"
 * is a worse instrument than the number itself. Above the cap the plan is a sample and the
 * counts beside it stay exact — no dot ever stands for a seat number, because the API
 * counts seats rather than identifying them.
 */
const PLAN_DOTS = 96;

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
  // The seat this student would get: the first one that is still free. Shown only when a
  // claim is possible, because a marker on a section you already hold is a lie — and it is
  // always a *place in the plan*, never a seat number the API could not honour.
  const yours = !registeredHere && section.available > 0;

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

      <header
        data-hue={courseHue(section.course.code)}
        className="relative flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-b border-line pb-5 pt-4"
      >
        <span aria-hidden className="hue-rule absolute inset-x-0 top-0 h-[3px]" />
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
          <h1 className="num mt-2 text-display font-medium hue-ink">{section.course.code}</h1>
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
        <div className="min-w-0 space-y-5">
          <section aria-labelledby="seats-heading" className="panel p-4">
            <div className="mb-3 flex items-baseline justify-between">
              <h2 id="seats-heading" className="label">
                Seats
              </h2>
              <span className="num text-caption text-muted">
                {section.seatsBooked} taken · {section.available} free
              </span>
            </div>

            <div className="flex justify-center py-3">
              <SeatRoom
                size="detail"
                available={section.available}
                capacity={section.capacity}
                yours={yours}
              />
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-4 border-t border-line pt-2.5">
              <span className="flex items-center gap-1.5 text-micro uppercase tracking-[0.13em] text-muted">
                <span className="h-[9px] w-[9px] rounded-full bg-line-strong" />
                taken
              </span>
              <span className="flex items-center gap-1.5 text-micro uppercase tracking-[0.13em] text-muted">
                <span className="h-[9px] w-[9px] rounded-full bg-avail" />
                free
              </span>
              {yours && (
                <span className="flex items-center gap-1.5 text-micro uppercase tracking-[0.13em] text-muted">
                  <span className="seat-yours h-[9px] w-[9px] rounded-full bg-accent" />
                  yours, if you claim
                </span>
              )}
              {section.capacity > PLAN_DOTS && (
                <span className="ml-auto text-micro uppercase tracking-[0.13em] text-muted">
                  plan shows {PLAN_DOTS} of {section.capacity} seats
                </span>
              )}
            </div>

            <dl className="mt-4 grid grid-cols-3 divide-x divide-line border-t border-line pt-3">
              <div className="pr-4">
                <dt className="label">Free</dt>
                <dd className={`num mt-1 text-head leading-none ${SEAT_TONE[seats]}`}>
                  {section.available}
                </dd>
              </div>
              <div className="px-4">
                <dt className="label">Taken</dt>
                <dd className="num mt-1 text-head leading-none">{section.seatsBooked}</dd>
              </div>
              <div className="pl-4">
                <dt className="label">Capacity</dt>
                <dd className="num mt-1 text-head leading-none text-muted">
                  {section.capacity}
                </dd>
              </div>
            </dl>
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

        <aside className="min-w-0 lg:sticky lg:top-20 lg:self-start">
          <div className="panel p-4">
            <div className="flex items-baseline justify-between">
              <span className="label">Availability</span>
              <span className={`num text-body ${SEAT_TONE[seats]}`}>
                {section.available}
                <span className="text-caption text-muted">/{section.capacity}</span>
              </span>
            </div>
            <div className="mt-3">
              <SeatRoom size="row" available={section.available} capacity={section.capacity} />
            </div>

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
