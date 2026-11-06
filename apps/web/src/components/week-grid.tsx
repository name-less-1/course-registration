"use client";

import {
  GRID_END,
  GRID_START,
  WEEK,
  blockColumns,
  blockGeometry,
  scheduleLabel,
} from "@/lib/schedule";
import { creditsOf } from "@/lib/catalogue";
import type { Section } from "@/lib/types";

function hourLabels(): string[] {
  const labels: string[] = [];
  for (let m = GRID_START; m < GRID_END; m += 60) {
    labels.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:00`);
  }
  return labels;
}

/**
 * The registered week. This is the artefact the product is really about: a list of rows
 * tells you what you clicked, a timetable tells you what your term looks like.
 *
 * Geometry is percentage-based so the same component serves the sticky panel and the
 * full-width page without a second layout. The column headers are their own row: putting
 * them inside each day column shifts every hour label by the header height, which is the
 * kind of 22-pixel lie a timetable cannot afford.
 */
export function WeekGrid({
  sections,
  variant = "compact",
}: {
  sections: Section[];
  variant?: "compact" | "full";
}) {
  const full = variant === "full";
  const hours = hourLabels();
  const gridHeight = full ? 480 : 168;

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between">
        <h2 className="text-[12px] font-medium uppercase tracking-wider text-muted">
          Your week
        </h2>
        <span className="num text-[11px] text-muted">
          {sections.length} sec · {creditsOf(sections)} cr
        </span>
      </div>

      <div className="overflow-hidden rounded-md border border-line bg-surface">
        <div className="flex border-b border-line">
          <div className="w-11 shrink-0 border-r border-line" aria-hidden />
          {WEEK.map((day) => (
            <div
              key={day}
              className="flex-1 border-r border-line py-1 text-center text-[10px] uppercase tracking-wider text-muted last:border-r-0"
            >
              {day}
            </div>
          ))}
        </div>

        <div className="relative flex">
          {/* The empty grid is still the artefact: an outline of the week with nothing
              in it says "nothing registered" more precisely than a sentence does. */}
          {sections.length === 0 && (
            <p className="pointer-events-none absolute inset-y-0 left-11 right-0 z-10 grid place-items-center px-4 text-center text-[12px] text-muted">
              Nothing registered yet — claim a section and it appears here.
            </p>
          )}

          <div
            className="relative w-11 shrink-0 border-r border-line"
            style={{ height: gridHeight }}
            aria-hidden
          >
            {hours.map((label, i) => (
              <span
                key={label}
                className="num absolute right-1.5 text-[10px] text-muted"
                style={{
                  top: `${(i / (hours.length - 1)) * 100}%`,
                  transform:
                    i === 0
                      ? "translateY(2px)"
                      : i === hours.length - 1
                        ? "translateY(calc(-100% - 2px))"
                        : "translateY(-50%)",
                }}
              >
                {label}
              </span>
            ))}
          </div>

          {WEEK.map((day) => {
            const blocks = sections
              .map((section) => ({
                section,
                geometry: blockGeometry(section.schedule),
                columns: blockColumns(section.schedule),
              }))
              .filter((b) => b.geometry && b.columns.includes(WEEK.indexOf(day)));

            return (
              <div
                key={day}
                className="relative flex-1 border-r border-line last:border-r-0"
                style={{ height: gridHeight }}
              >
                {/* hour rules */}
                {hours.map((label, i) => (
                  <span
                    key={label}
                    aria-hidden
                    className="absolute inset-x-0 border-t border-line/60"
                    style={{ top: `${(i / (hours.length - 1)) * 100}%` }}
                  />
                ))}

                {blocks.map(({ section, geometry }) => (
                  <div
                    key={`${day}-${section.id}`}
                    title={`${section.course.code} ${section.course.title} · ${scheduleLabel(section.schedule)}`}
                    className="absolute inset-x-0.5 overflow-hidden rounded-sm border border-accent/40 bg-accent/10 px-1 py-0.5 text-[10px] leading-tight text-fg"
                    style={{ top: `${geometry!.top}%`, height: `${geometry!.height}%` }}
                  >
                    <span className="num font-medium">{section.course.code}</span>
                    {full && (
                      <span className="mt-0.5 block truncate text-[10px] text-muted">
                        {section.schedule.room ?? section.instructor}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
