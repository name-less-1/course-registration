/** Wire shapes from the Nest API. Kept hand-written (not generated) so drift is visible. */

export type Role = "student" | "registrar" | "admin";

export interface Course {
  code: string;
  title: string;
  credits: number;
  department: string;
}

export interface Schedule {
  days?: string[];
  start?: string;
  end?: string;
  room?: string;
}

export interface Section {
  id: string;
  course: Course;
  termId: string;
  instructor: string;
  schedule: Schedule;
  capacity: number;
  seatsBooked: number;
  available: number;
  hot: boolean;
}

export type TermState = "upcoming" | "open" | "closed";

export interface Term {
  id: string;
  name: string;
  registrationOpensAt: string;
  registrationClosesAt: string;
  state: TermState;
}

export interface Registration {
  _id: string;
  sectionId: string;
  termId: string;
  status: string;
  createdAt: string;
}

export interface User {
  id: string;
  email: string;
  role: Role;
  studentId?: string;
  priorityTier: number;
}

/** What `POST /registrations` answers with on success (replays answer identically). */
export interface ClaimResult {
  registrationId: string;
  sectionId: string;
  status: string;
}
