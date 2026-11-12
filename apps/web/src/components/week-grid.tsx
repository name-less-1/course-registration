"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  GRID_END,
  GRID_START,
  WEEK,
  blockColumns,
  blockGeometry,
} from "@/lib/schedule";
import { creditsOf } from "@/lib/catalogue";
import type { Section } from "@/lib/types";

const SPAN = GRID_END - GRID_START;

function hourLabel(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:00`;
}

/**
 * Ticks are a fraction of the whole span, not `i / (ticks - 1)` over a list that stops at
 * 17:00 — that older arithmetic put the "17:00" label on the 18:00 rule, which is a
 * one-hour lie on the only axis a timetable cannot afford to lie about.
 */
function ticks(step: number): { label: string; top: number }[] {
  const out: { label: string; top: number }[] = [];
  for (let m = GRID_START; m <= GRID_END; m += step) {
    out.push({ label: hourLabel(m), top: ((m - GRID_START) / SPAN) * 100 });
  }
  return out;
}

function rules(step: number): number[] {
  const out: number[] = [];
  for (let m = GRID_START; m <= GRID_END; m += step) {
    out.push(((m - GRID_START) / SPAN) * 100);
  }
  return out;
}

/**
 * The registered week. This is the artefact the product is really about: a list of rows
 * tells you what you clicked, a timetable tells you what your term looks like.
 *
 * Geometry is percentage-based so the same component serves the sidebar and the full-width
 * page without a second layout. The column headers are their own row: putting them inside
 * each day column shifts every hour label by the header height, which is the kind of
 * 22-pixel lie a timetable cannot afford.
 *
 * `preview` draws an unclaimed section in place, dashed and neutral. Pointing at a row in
 * the catalogue is therefore a question — "where would this go?" — that the timetable
 * answers before the student commits. A preview that would clash turns amber, because a
 * clash is a state and colour is only ever state.
 *
 * Keyboard: blocks are real buttons in DOM order (day, then time). Arrow left/right walks
 * to the nearest block in the adjacent non-empty day, up/down walks within a day, so the
 * grid is navigable without a pointer and without a synthetic roving tabindex.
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
  const bodyRef = useRef<HTMLDivElement>(null);
  const [clock, setClock] = useState<{ day: number; top: number | null } | null>(null);

  const gridHeight = full ? 520 : 200;
  const rail = full ? "w-14" : "w-10";
  const labelStep = full ? 60 : 120;
  const ruleStep = full ? 30 : 60;
  const marks = ticks(labelStep);
  const rulesAt = rules(ruleStep);
  const empty = sections.length === 0 && !preview;

  // "Now" is a line across the grid, but only when the line would fall inside it. Computed
  // after mount: rendering it on the server would bake the build machine's clock into the
  // first paint and then disagree with the browser. The day is tracked even outside
  // teaching hours, so the column header still knows what today is at 21:00.
  useEffect(() => {
    function tick() {
      const d = new Date();
      const day = d.getDay() - 1; // Mon = 0
      if (day < 0 || day > 4) {
        setClock(null);
        return;
      }
      const minutes = d.getHours() * 60 + d.getMinutes();
      const inside = minutes >= GRID_START && minutes <= GRID_END;
      setClock({
        day,
        top: inside ? ((minutes - GRID_START) / SPAN) * 100 : null,
      });
    }
    tick();
    const id = setInterval(tick, 60_000);
    return () => clearInterval(id);
  }, []);

  /**
   * Two-dimensional arrow keys over a layout that is one-dimensional in the DOM. Right and
   * left skip empty days rather than swallowing the key, so a week with one Monday section
   * still responds to a right-arrow.
   */
  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    // `data-block=""` is an empty string, which is falsy: test for the attribute, not the value.
    if (!target.hasAttribute("data-block")) return;

    const day = Number(target.dataset.day);
    const top = Number(target.dataset.top);
    const blocks = Array.from(
      bodyRef.current?.querySelectorAll<HTMLElement>("[data-block]") ?? [],
    );
    let next: HTMLElement | undefined;

    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      const step = event.key === "ArrowRight" ? 1 : -1;
      for (let d = day + step; d >= 0 && d < WEEK.length; d += step) {
        const column = blocks.filter((b) => Number(b.dataset.day) === d);
        if (column.length) {
          next = column.reduce((best, b) =>
            Math.abs(Number(b.dataset.top) - top) <
            Math.abs(Number(best.dataset.top) - top)
              ? b
              : best,
          );
          break;
        }
      }
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const column = blocks
        .filter((b) => Number(b.dataset.day) === day)
        .sort((a, b) => Number(a.dataset.top) - Number(b.dataset.top));
      next = column[column.indexOf(target) + (event.key === "ArrowDown" ? 1 : -1)];
    }

    if (next) {
      event.preventDefault();
      next.focus();
    }
  }

  return (
    <div>
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h2 className="label">Your week</h2>
        <span className="num text-caption text-muted">
          {sections.length} {full ? (sections.length === 1 ? "section" : "sections") : "sec"}
          <span className="mx-1 text-line-strong">·</span>
          {creditsOf(sections)} cr
        </span>
      </div>

      <div className="overflow-hidden rounded-[4px] border border-line bg-surface">
        {/* Header row: the labels sit above the columns, not in them. */}
        <div className="flex border-b border-line bg-surface-2/40">
          <div className={`${rail} shrink-0`} aria-hidden />
          {WEEK.map((day, index) => {
            const today = clock?.day === index;
            return (
              <div
                key={day}
                className={`flex flex-1 items-center justify-center gap-1 border-l border-line py-1.5 ${
                  today ? "bg-surface-2 text-fg" : "text-muted"
                }`}
              >
                <span className="text-micro font-medium uppercase tracking-[0.13em]">
                  {day.slice(0, 3)}
                </span>
              </div>
            );
          })}
        </div>

        <div className="relative flex" ref={bodyRef} onKeyDown={onKeyDown}>
          {/* The empty grid is still the artefact: an outline of the week with nothing
              in it says "nothing registered" more precisely than a sentence does. */}
          {empty && (
            <p className="pointer-events-none absolute inset-y-0 left-10 right-0 z-10 grid place-items-center px-3 text-center text-caption leading-relaxed text-muted">
              Nothing registered yet.
              <br />
              Point at a section to see where it lands.
            </p>
          )}

          {/* One line across the week, not a segment per column: at 13:20 the line should
              say "you are here", and a five-segment line reads as five false starts. */}
          {clock?.top != null && (
            <span
              aria-hidden
              className="pointer-events-none absolute right-0 z-20 h-px bg-fg/25"
              style={{ top: `${clock.top}%`, left: full ? 56 : 40 }}
            />
          )}

          {/* Hour rail. Labels are nudged at the two ends so the first and last do not
              hang outside the grid they describe. */}
          <div
            className={`${rail} relative shrink-0`}
            style={{ height: gridHeight }}
            aria-hidden
          >
            {marks.map(({ label, top }, index) => (
              <span
                key={label}
                className="num absolute right-2 text-micro text-muted"
                style={{
                  top: `${top}%`,
                  transform:
                    index === 0
                      ? "translateY(1px)"
                      : index === marks.length - 1
                        ? "translateY(calc(-100% - 1px))"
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
                className="relative flex-1 border-l border-line"
                style={{ height: gridHeight }}
              >
                {rulesAt.map((top) => (
                  <span
                    key={top}
                    aria-hidden
                    className={`absolute inset-x-0 border-t ${
                      marks.some((m) => m.top === top)
                        ? "border-line/70"
                        : "border-line/30"
                    }`}
                    style={{ top: `${top}%` }}
                  />
                ))}

                {clock?.top != null && clock.day === dayIndex && (
                  <span
                    aria-hidden
                    className="pointer-events-none absolute left-0 z-20 h-1.5 w-1.5 -translate-y-1/2 rounded-full bg-fg/50"
                    style={{ top: `${clock.top}%` }}
                  />
                )}

                {blocks.map(({ section, geometry }) => (
                  <Link
                    key={`${day}-${section.id}`}
                    href={`/sections/${section.id}`}
                    data-block=""
                    data-day={dayIndex}
                    data-top={geometry!.top}
                    title={`${section.course.code} ${section.course.title} · ${
                      (section.schedule.days ?? []).join("/")
                    } ${section.schedule.start ?? ""}–${section.schedule.end ?? ""} · ${
                      section.schedule.room ?? ""
                    }`}
                    aria-label={`${section.course.code} ${section.course.title}, ${
                      (section.schedule.days ?? []).join(", ")
                    } ${section.schedule.start ?? ""} to ${section.schedule.end ?? ""}, ${
                      section.schedule.room ?? "room to be announced"
                    }`}
                    className="absolute inset-x-[3px] overflow-hidden rounded-[2px] border border-line-strong bg-surface-2 px-1.5 py-1 text-left transition-colors hover:border-fg/40 hover:bg-surface-2/80"
                    style={{
                      top: `${geometry!.top}%`,
                      height: `${geometry!.height}%`,
                    }}
                  >
                    <span
                      aria-hidden
                      className="absolute inset-y-0 left-0 w-[2px] bg-avail/80"
                    />
                    <span className="num block truncate text-micro font-medium text-fg">
                      {section.course.code}
                    </span>
                    {full && (
                      <>
                        <span className="mt-0.5 block truncate text-caption leading-tight text-fg/80">
                          {section.course.title}
                        </span>
                        <span className="num mt-0.5 block truncate text-micro text-muted">
                          {section.schedule.start}
                          {section.schedule.room ? ` · ${section.schedule.room}` : ""}
                        </span>
                      </>
                    )}
                  </Link>
                ))}

                {ghost?.geometry && ghost.columns.includes(dayIndex) && preview && (
                  <div
                    aria-hidden
                    title={`${preview.course.code} · would meet here${
                      previewClash ? " — clashes with a section you hold" : ""
                    }`}
                    className={`pointer-events-none absolute inset-x-[3px] overflow-hidden rounded-[2px] border border-dashed px-1.5 py-1 ${
                      previewClash
                        ? "border-low/70 bg-low/10 text-low"
                        : "border-line-strong bg-surface/70 text-muted"
                    }`}
                    style={{
                      top: `${ghost.geometry.top}%`,
                      height: `${ghost.geometry.height}%`,
                    }}
                  >
                    <span className="num block truncate text-micro font-medium">
                      {preview.course.code}
                    </span>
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
