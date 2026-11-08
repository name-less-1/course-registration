"use client";

import {
  GRID_END,
  GRID_START,
  WEEK,
  blockColumns,
  blockGeometry,
} from "@/lib/schedule";
import { creditsOf } from "@/lib/catalogue";
import type { Section } from "@/lib/types";

/**
 * Tick marks every two hours, running 08:00 to 18:00 inclusive.
 *
 * The offset is a fraction of the whole span, not `i / (ticks - 1)` over a list that
 * stops at 17:00 — that older arithmetic put the "17:00" label on the 18:00 rule, which
 * is a one-hour lie on the only axis a timetable cannot afford to lie about.
 */
function ticks(): { label: string; top: number }[] {
  const span = GRID_END - GRID_START;
  const out: { label: string; top: number }[] = [];
  for (let m = GRID_START; m <= GRID_END; m += 120) {
    out.push({
      label: `${String(Math.floor(m / 60)).padStart(2, "0")}:00`,
      top: ((m - GRID_START) / span) * 100,
    });
  }
  return out;
}

/**
 * The registered week. This is the artefact the product is really about: a list of rows
 * tells you what you clicked, a timetable tells you what your term looks like.
 *
 * Geometry is percentage-based so the same component serves the sticky panel and the
 * full-width page without a second layout. The column headers are their own row: putting
 * them inside each day column shifts every hour label by the header height, which is the
 * kind of 22-pixel lie a timetable cannot afford.
 *
 * `preview` draws an unclaimed section in place, dashed and muted. Pointing at a row in
 * the catalogue is therefore a question — "where would this go?" — that the timetable
 * answers before the student commits.
 */
export function WeekGrid({
  sections,
  preview = null,
  previewClash = false,
  variant = "compact",
}: {
  sections: Section[];
  preview?: Section | null;
  previewClash?: boolean;
  variant?: "compact" | "full";
}) {
  const full = variant === "full";
  const marks = ticks();
  const gridHeight = full ? 460 : 184;
  const empty = sections.length === 0 && !preview;

  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between">
        <h2 className="label">Your week</h2>
        <span className="num text-[10px] text-muted">
          {sections.length} sec · {creditsOf(sections)} cr
        </span>
      </div>

      <div className="overflow-hidden rounded-[4px] border border-line bg-surface">
        <div className="flex border-b border-line">
          <div className="w-10 shrink-0 border-r border-line" aria-hidden />
          {WEEK.map((day) => (
            <div
              key={day}
              className="flex-1 border-r border-line py-1 text-center text-[9px] uppercase tracking-[0.12em] text-muted last:border-r-0"
            >
              {day}
            </div>
          ))}
        </div>

        <div className="relative flex">
          {/* The empty grid is still the artefact: an outline of the week with nothing
              in it says "nothing registered" more precisely than a sentence does. */}
          {empty && (
            <p className="pointer-events-none absolute inset-y-0 left-10 right-0 z-10 grid place-items-center px-3 text-center text-[11px] leading-relaxed text-muted">
              Nothing registered yet.
              <br />
              Point at a section to see where it lands.
            </p>
          )}

          <div
            className="relative w-10 shrink-0 border-r border-line"
            style={{ height: gridHeight }}
            aria-hidden
          >
            {marks.map(({ label, top }, index) => (
              <span
                key={label}
                className="num absolute right-1.5 text-[9px] text-muted"
                style={{
                  top: `${top}%`,
                  transform:
                    index === 0
                      ? "translateY(2px)"
                      : index === marks.length - 1
                        ? "translateY(calc(-100% - 2px))"
                        : "translateY(-50%)",
                }}
              >
                {label}
              </span>
            ))}
          </div>

          {WEEK.map((day, dayIndex) => {
            const blocks = sections
              .map((section) => ({
                section,
                geometry: blockGeometry(section.schedule),
                columns: blockColumns(section.schedule),
              }))
              .filter((b) => b.geometry && b.columns.includes(dayIndex));

            const ghost = preview
              ? {
                  geometry: blockGeometry(preview.schedule),
                  columns: blockColumns(preview.schedule),
                }
              : null;

            return (
              <div
                key={day}
                className="relative flex-1 border-r border-line last:border-r-0"
                style={{ height: gridHeight }}
              >
                {marks.map(({ label, top }) => (
                  <span
                    key={label}
                    aria-hidden
                    className="absolute inset-x-0 border-t border-line/45"
                    style={{ top: `${top}%` }}
                  />
                ))}

                {blocks.map(({ section, geometry }) => (
                  <div
                    key={`${day}-${section.id}`}
                    title={`${section.course.code} ${section.course.title} · ${
                      (section.schedule.days ?? []).join("/")
                    } ${section.schedule.start ?? ""}–${section.schedule.end ?? ""} · ${
                      section.schedule.room ?? ""
                    }`}
                    className="absolute inset-x-[2px] overflow-hidden rounded-[3px] border border-accent/30 bg-accent/15 px-1 py-0.5 text-[9px] leading-tight text-fg shadow-[inset_2px_0_0_0_var(--accent)]"
                    style={{ top: `${geometry!.top}%`, height: `${geometry!.height}%` }}
                  >
                    <span className="num block truncate font-medium">{section.course.code}</span>
                    {full && (
                      <span className="num mt-0.5 block truncate text-[9px] text-muted">
                        {section.schedule.room ?? section.instructor}
                      </span>
                    )}
                  </div>
                ))}

                {ghost?.geometry && ghost.columns.includes(dayIndex) && preview && (
                  <div
                    title={`${preview.course.code} · would meet here${
                      previewClash ? " — clashes with a section you hold" : ""
                    }`}
                    className={`pointer-events-none absolute inset-x-[2px] overflow-hidden rounded-[3px] border border-dashed px-1 py-0.5 text-[9px] leading-tight ${
                      previewClash
                        ? "border-low/70 bg-low/10 text-low"
                        : "border-accent/60 bg-accent/[0.06] text-accent/80"
                    }`}
                    style={{ top: `${ghost.geometry.top}%`, height: `${ghost.geometry.height}%` }}
                  >
                    <span className="num block truncate">{preview.course.code}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
