import Link from "next/link";
import { redirect } from "next/navigation";
import { Unreachable } from "@/components/unreachable";
import { WeekGrid } from "@/components/week-grid";
import { currentTerm, creditsOf, sectionsForTerm, type Health } from "@/lib/catalogue";
import { conflictsWith, scheduleLabel, weekOrder, weeklyHours } from "@/lib/schedule";
import { authedServerFetch, getSession, serverFetch } from "@/lib/session";
import type { Registration, Section, Term } from "@/lib/types";

export const metadata = { title: "My week" };

const CREDITS_CEILING = 21;

export default async function SchedulePage() {
  const user = await getSession();
  if (!user) redirect("/login?next=/schedule");

  const [sections, terms, mine, health] = await Promise.all([
    serverFetch<Section[]>("/sections"),
    serverFetch<Term[]>("/terms"),
    authedServerFetch<Registration[]>("/registrations/mine"),
    serverFetch<Health>("/health"),
  ]);

  if (!sections || !terms) {
    return <Unreachable health={health} what="Your week" retryHref="/schedule" />;
  }

  const term = currentTerm(terms);
  const byId = new Map(sectionsForTerm(sections, term).map((s) => [s.id, s]));
  const registered = (mine ?? [])
    .map((registration) => byId.get(String(registration.sectionId)))
    .filter((section): section is Section => Boolean(section))
    .sort((a, b) => weekOrder(a) - weekOrder(b));

  const credits = creditsOf(registered);
  const hours = weeklyHours(registered);

  // A clash here would mean the server let an overlapping claim through. The UI is not
  // the place to enforce it, but it is the place to say it happened.
  const clashes = registered.flatMap((section) =>
    conflictsWith(section, registered).map((other) => ({ section, other })),
  );

  const contactHours = hours % 1 === 0 ? String(hours) : hours.toFixed(1);
  const over = credits > CREDITS_CEILING;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-x-8 gap-y-4 border-b border-line pb-4">
        <div className="min-w-0">
          <p className="label">{term ? `${term.name} · ${term.state}` : "Your week"}</p>
          <h1 className="mt-1.5 text-[26px] font-medium leading-none tracking-[-0.025em]">
            My week
          </h1>
          <p className="mt-2 text-[12px] text-muted">
            {registered.length === 0
              ? "Nothing claimed yet — the grid is built from real section times."
              : `Built from the real meeting times of ${registered.length} claimed section${
                  registered.length === 1 ? "" : "s"
                }.`}
          </p>
        </div>

        <div className="flex shrink-0 items-end gap-7">
          <dl className="flex gap-7">
            <div>
              <dt className="label">Sections</dt>
              <dd className="num mt-1 text-[19px] leading-none">{registered.length}</dd>
            </div>
            <div>
              <dt className="label">Credits</dt>
              <dd className={`num mt-1 text-[19px] leading-none ${over ? "text-low" : ""}`}>
                {credits}
                <span className="text-[11px] text-muted">/{CREDITS_CEILING}</span>
              </dd>
            </div>
            <div>
              <dt className="label">Contact h</dt>
              <dd className="num mt-1 text-[19px] leading-none">{contactHours}</dd>
            </div>
          </dl>
          <Link
            href="/"
            className="flex h-9 items-center rounded-[3px] border border-accent/40 px-3 text-[12px] text-accent transition-colors hover:border-accent hover:bg-accent/10"
          >
            Claim another section
          </Link>
        </div>
      </header>

      {credits > CREDITS_CEILING && (
        <p className="rounded-sm border border-low/40 bg-low/10 px-3 py-2 text-[12px] text-low">
          {credits} credits is above a typical full load ({CREDITS_CEILING}). The registrar
          rule is advisory here — nothing was blocked.
        </p>
      )}

      {clashes.length > 0 && (
        <div className="rounded-sm border border-full/40 bg-full/10 px-3 py-2 text-[12px] text-full">
          <p className="font-medium">Overlapping sections in your registration</p>
          <ul className="mt-1 space-y-0.5 text-[11px]">
            {clashes.map(({ section, other }) => (
              <li key={`${section.id}-${other.id}`}>
                <span className="num">{section.course.code}</span> overlaps{" "}
                <span className="num">{other.course.code}</span> —{" "}
                {scheduleLabel(section.schedule)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {registered.length === 0 ? (
        <div className="rounded-md border border-dashed border-line px-6 py-16 text-center">
          <p className="text-[14px] text-fg">You have not claimed a section yet</p>
          <p className="mx-auto mt-1 max-w-sm text-[12px] leading-relaxed text-muted">
            The week is built from real section times, so it stays empty until the API has
            something to put in it.
          </p>
          <Link
            href="/"
            className="mt-4 inline-block rounded-sm border border-accent/50 bg-accent/10 px-3 py-1.5 text-[12px] text-accent hover:bg-accent/20"
          >
            Open the catalogue
          </Link>
        </div>
      ) : (
        <>
          <WeekGrid sections={registered} variant="full" />

          <section aria-labelledby="registered-heading">
            <div className="mb-1.5 flex items-baseline justify-between">
              <h2 id="registered-heading" className="label">
                Registered sections
              </h2>
              <span className="num text-[10px] text-muted">
                {registered.length} active
              </span>
            </div>

            <div className="overflow-hidden rounded-[4px] border border-line bg-surface">
              <div className="label hidden grid-cols-[72px_minmax(0,1fr)_190px_150px_40px] gap-3 border-b border-line px-3 py-2 md:grid">
                <span>Code</span>
                <span>Course</span>
                <span>When</span>
                <span>Instructor</span>
                <span className="text-right">Cr</span>
              </div>
              <ul>
                {registered.map((section) => (
                  <li
                    key={section.id}
                    className="grid grid-cols-[52px_minmax(0,1fr)_40px] items-center gap-x-3 gap-y-0.5 border-b border-line/60 px-3 py-2.5 transition-colors last:border-b-0 hover:bg-surface-2/60 md:grid-cols-[72px_minmax(0,1fr)_190px_150px_40px]"
                  >
                    <Link
                      href={`/sections/${section.id}`}
                      className="num text-[12px] font-medium text-fg hover:text-accent"
                    >
                      {section.course.code}
                    </Link>
                    <div className="min-w-0">
                      <Link
                        href={`/sections/${section.id}`}
                        className="block truncate text-[13px] text-fg hover:text-accent"
                      >
                        {section.course.title}
                      </Link>
                      <span className="label mt-0.5 block">{section.course.department}</span>
                      {/* One line on a phone: the columns that do not fit are folded in. */}
                      <span className="num mt-1 block text-[11px] text-muted md:hidden">
                        {scheduleLabel(section.schedule)} · {section.instructor}
                      </span>
                    </div>
                    <span className="num hidden truncate text-[11px] text-muted md:block">
                      {scheduleLabel(section.schedule)}
                    </span>
                    <span className="hidden truncate text-[11px] text-muted md:block">
                      {section.instructor}
                    </span>
                    <span className="num text-right text-[12px] text-fg">
                      {section.course.credits}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
