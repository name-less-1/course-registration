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

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-[15px] font-medium tracking-tight">My week</h1>
          <p className="mt-0.5 text-[12px] text-muted">
            {term?.name ?? "no term"} ·{" "}
            <span className="num">{registered.length} sections</span> ·{" "}
            <span className="num">{credits} credits</span> ·{" "}
            <span className="num">{hours % 1 === 0 ? hours : hours.toFixed(1)} contact h/week</span>
          </p>
        </div>
        <Link
          href="/"
          className="rounded-sm border border-line px-3 py-1.5 text-[12px] text-fg hover:border-line-strong"
        >
          Claim another section
        </Link>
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
            <div className="mb-2 flex items-baseline justify-between">
              <h2
                id="registered-heading"
                className="text-[12px] font-medium uppercase tracking-wider text-muted"
              >
                Registered sections
              </h2>
              <span className="num text-[11px] text-muted">
                {registered.length} active
              </span>
            </div>

            <ul className="overflow-hidden rounded-md border border-line bg-surface">
              <li className="hidden grid-cols-[72px_minmax(0,1fr)_170px_120px_56px] items-center gap-3 border-b border-line bg-surface-2 px-3 py-1.5 text-[10px] uppercase tracking-wider text-muted md:grid">
                <span>Code</span>
                <span>Course</span>
                <span>When</span>
                <span>Instructor</span>
                <span className="text-right">Cr</span>
              </li>
              {registered.map((section) => (
                <li
                  key={section.id}
                  className="grid grid-cols-[52px_minmax(0,1fr)_40px] items-center gap-x-3 gap-y-0.5 border-b border-line px-3 py-2 last:border-b-0 hover:bg-surface-2/60 md:grid-cols-[72px_minmax(0,1fr)_170px_120px_56px]"
                >
                  <Link
                    href={`/sections/${section.id}`}
                    className="num text-[12px] font-medium text-accent hover:underline"
                  >
                    {section.course.code}
                  </Link>
                  <div className="min-w-0">
                    <Link
                      href={`/sections/${section.id}`}
                      className="block truncate text-[13px] text-fg hover:underline"
                    >
                      {section.course.title}
                    </Link>
                    <span className="text-[11px] text-muted">
                      {section.course.department}
                    </span>
                    {/* One line on a phone: the columns that do not fit are folded in. */}
                    <span className="num mt-0.5 block text-[11px] text-muted md:hidden">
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
          </section>
        </>
      )}
    </div>
  );
}
