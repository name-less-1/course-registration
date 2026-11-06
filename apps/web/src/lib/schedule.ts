import type { Schedule, Section } from "./types";

/**
 * Timetable arithmetic. This is the only place the app reasons about time, and it is the
 * one place where an off-by-one is invisible: 10:00–11:30 and 11:30–13:00 touch, and must
 * not count as a clash.
 */

export const WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri"] as const;
export type Day = (typeof WEEK)[number];

const ORDER: Record<string, number> = {
  mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6,
};

/** "09:30" -> 570. Returns null for anything that is not a clock time. */
export function toMinutes(value?: string): number | null {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

export function daysOf(schedule: Schedule): string[] {
  return (schedule.days ?? [])
    .map((d) => d.slice(0, 3).toLowerCase())
    .filter((d) => d in ORDER);
}

export function dayIndex(day: string): number | null {
  const key = day.slice(0, 3).toLowerCase();
  return key in ORDER ? ORDER[key] : null;
}

/**
 * Two sections clash when they share a day and their intervals overlap with positive
 * length. Missing schedule data is treated as "cannot prove a clash" — the UI must not
 * invent a conflict it cannot justify.
 */
export function overlaps(a: Schedule, b: Schedule): boolean {
  const startA = toMinutes(a.start);
  const endA = toMinutes(a.end);
  const startB = toMinutes(b.start);
  const endB = toMinutes(b.end);
  if (startA === null || endA === null || startB === null || endB === null) return false;
  if (endA <= startA || endB <= startB) return false;

  const daysA = new Set(daysOf(a));
  const shared = daysOf(b).some((d) => daysA.has(d));
  if (!shared) return false;

  return startA < endB && startB < endA;
}

export function conflictsWith(target: Section, others: Section[]): Section[] {
  return others.filter(
    (other) => other.id !== target.id && overlaps(target.schedule, other.schedule),
  );
}

/** "Mon/Wed 09:00–10:30 · B120" — the compact form used in a table row. */
export function scheduleLabel(schedule: Schedule): string {
  const days = (schedule.days ?? []).join("/");
  const time =
    schedule.start && schedule.end ? `${schedule.start}–${schedule.end}` : "";
  const room = schedule.room ? ` · ${schedule.room}` : "";
  return [days, time].filter(Boolean).join(" ") + room;
}

/** Grid geometry: the week runs 08:00–18:00, with a 30-minute row. */
export const GRID_START = 8 * 60;
export const GRID_END = 18 * 60;
export const GRID_STEP = 30;

export function gridRows(): string[] {
  const rows: string[] = [];
  for (let m = GRID_START; m < GRID_END; m += GRID_STEP) {
    rows.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  }
  return rows;
}

/** Clamped so a block can never be drawn outside the grid it belongs to. */
export function blockGeometry(schedule: Schedule): { top: number; height: number } | null {
  const start = toMinutes(schedule.start);
  const end = toMinutes(schedule.end);
  if (start === null || end === null || end <= start) return null;
  const clampedStart = Math.max(GRID_START, Math.min(start, GRID_END));
  const clampedEnd = Math.max(GRID_START, Math.min(end, GRID_END));
  if (clampedEnd <= clampedStart) return null;
  return {
    top: ((clampedStart - GRID_START) / GRID_STEP) * 100,
    height: ((clampedEnd - clampedStart) / GRID_STEP) * 100,
  };
}

/** Which weekday column a block starts in, and how many columns it spans. */
export function blockColumns(schedule: Schedule): number[] {
  return daysOf(schedule)
    .map(dayIndex)
    .filter((i): i is number => i !== null && i < WEEK.length)
    .filter((i, idx, all) => all.indexOf(i) === idx);
}

/** Sort order for a week: earliest weekday, then earliest start. */
export function weekOrder(section: Section): number {
  const day = Math.min(...blockColumns(section.schedule), WEEK.length);
  return day * 1440 + (toMinutes(section.schedule.start) ?? 0);
}

/** Contact hours per week: duration × number of meeting days. */
export function weeklyHours(sections: Section[]): number {
  return sections.reduce((sum, section) => {
    const start = toMinutes(section.schedule.start);
    const end = toMinutes(section.schedule.end);
    const days = daysOf(section.schedule).length;
    if (start === null || end === null || end <= start) return sum;
    return sum + ((end - start) / 60) * days;
  }, 0);
}
