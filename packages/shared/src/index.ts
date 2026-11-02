import { z } from "zod";

/** Roles enforced server-side via RBAC (README §2.1). */
export const ROLES = ["student", "registrar", "admin"] as const;
export type Role = (typeof ROLES)[number];

/** Registrations lifecycle (README §4.1). */
export const REGISTRATION_STATUSES = ["active", "dropped", "waitlisted"] as const;
export type RegistrationStatus = (typeof REGISTRATION_STATUSES)[number];

/**
 * The seat-claim implementations from README §5. Selected by env SEAT_STRATEGY so the
 * same workload can be replayed against each version in a single deployment.
 */
export const SEAT_STRATEGIES = ["v0", "v1", "v1b", "v2"] as const;
export type SeatStrategy = (typeof SEAT_STRATEGIES)[number];

export const API_PREFIX = "api/v1";

/** Body of POST /api/v1/registrations. idempotencyKey is required from V1 onward. */
export const registerBodySchema = z.object({
  sectionId: z.string().min(1),
  idempotencyKey: z.string().min(8).max(128).optional(),
});
export type RegisterBody = z.infer<typeof registerBodySchema>;

export const loginBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});
export type LoginBody = z.infer<typeof loginBodySchema>;

export const signupBodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(8).max(128),
  studentId: z.string().min(1).optional(),
});
export type SignupBody = z.infer<typeof signupBodySchema>;

export const scheduleSchema = z.object({
  days: z.array(z.string()).optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  room: z.string().optional(),
});
export type ScheduleBody = z.infer<typeof scheduleSchema>;

export const createCourseBodySchema = z.object({
  code: z.string().min(2).max(16),
  title: z.string().min(1).max(200),
  credits: z.number().int().min(1).max(12),
  department: z.string().min(1).max(100),
});
export type CreateCourseBody = z.infer<typeof createCourseBodySchema>;

export const createSectionBodySchema = z.object({
  courseId: z.string().min(1),
  termId: z.string().min(1),
  instructor: z.string().min(1).max(120),
  capacity: z.number().int().min(0).max(1000),
  schedule: scheduleSchema.optional(),
});
export type CreateSectionBody = z.infer<typeof createSectionBodySchema>;
