import type { Section, Term } from "./types";

export interface Health {
  status: "ok" | "degraded";
  mongo: string;
  redis: string;
  strategy?: string;
  gate?: "not-used" | { state: "active" | "bypassed" | "shedding"; mode?: string };
  /** Absent on an older API; the page degrades to "unknown" rather than throwing. */
  reconcile?: {
    intervalMs: number;
    quiescenceMs: number;
    last: {
      mode: "boot" | "sweep";
      startedAt: string;
      durationMs: number;
      repairedSections: number;
      seatsBookedDrift: number;
      redisDrift: number;
    } | null;
  };
}

/** The term the catalogue is about: the first open one, else the newest. */
export function currentTerm(terms: Term[] | null): Term | null {
  if (!terms?.length) return null;
  return terms.find((t) => t.state === "open") ?? terms[0];
}

export function formatClosing(term: Term | null): string {
  if (!term) return "no registration window";
  const closes = new Date(term.registrationClosesAt);
  const date = closes.toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
  });
  const time = closes.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  });
  if (term.state === "closed") return `closed ${date}, ${time}`;
  if (term.state === "upcoming") {
    const opens = new Date(term.registrationOpensAt);
    return `opens ${opens.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${opens.toLocaleTimeString(
      "en-GB",
      { hour: "2-digit", minute: "2-digit" },
    )}`;
  }
  return `closes ${date}, ${time}`;
}

export type SeatState = "avail" | "low" | "full";

export function seatState(available: number): SeatState {
  if (available <= 0) return "full";
  if (available <= 5) return "low";
  return "avail";
}

/**
 * Identity colour, hashed from the course code.
 *
 * The hash matters more than the palette: the same course has to be the same colour in the
 * catalogue, on the week grid and on its section page, or the colour stops being a way to
 * find things and becomes decoration. It is stable across reloads because it only reads the
 * code, and it is shared by every surface because it lives here rather than in a component.
 */
export const COURSE_HUES = 5;

export function courseHue(code: string | undefined): number {
  if (!code) return 1;
  let hash = 0;
  for (let i = 0; i < code.length; i += 1) {
    hash = (hash * 31 + code.charCodeAt(i)) >>> 0;
  }
  return (hash % COURSE_HUES) + 1;
}

/**
 * `/sections` is unfiltered so the same response can answer for any term. Narrowing here
 * keeps the campaign's race section and any future term out of the catalogue view.
 */
export function sectionsForTerm(sections: Section[], term: Term | null): Section[] {
  if (!term) return sections;
  return sections.filter((s) => String(s.termId) === String(term.id));
}

export function departmentOf(section: Section): string {
  return section.course?.department ?? "—";
}

export function creditsOf(sections: Section[]): number {
  return sections.reduce((sum, s) => sum + (s.course?.credits ?? 0), 0);
}
