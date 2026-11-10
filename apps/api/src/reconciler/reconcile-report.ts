/**
 * What one reconcile pass did. Returned by `POST /reconcile`, logged once per pass, and
 * mirrored into the `reconcile_*` metrics (PLAN §16 C).
 *
 * `drift` is measured in seats and is the absolute difference between what the store
 * claimed and what `registrations` says, for the sections the pass was able to judge.
 * Zero is the healthy value: the campaign reads this alongside
 * `registration_attempts_total` so "no drift" can never be confused with "the reconciler
 * is not running". Sections it declined (a claim in flight, the quiet window, a lease)
 * are reported separately as `skipped*`, because a counter that looks high while a claim
 * is mid-insert is not drift and would otherwise make a busy healthy system look broken.
 */
export type ReconcileMode = "boot" | "sweep";

export interface ReconcileReport {
  mode: ReconcileMode;
  /** Sections examined. A pass is a full scan by design — sampling would hide drift. */
  sections: number;
  /** Seats of |seatsBooked - count(active)| seen at the start of the pass. */
  seatsBookedDrift: number;
  /** Seats of |redis budget - (capacity - active)| seen at the start of the pass. */
  redisDrift: number;
  /** Sections whose gate budget was rewritten. Zero outside V2, which has no budget. */
  redisWrites: number;
  /** Sections whose monotonic counter was rewritten. */
  repairedSections: number;
  /** Repairs postponed because a claim touched the section inside the quiet window. */
  /**
   * Sections a pass declined to judge because a claim was in flight, or touched the
   * section inside the quiet window. Nothing is known to be wrong with them - the pass
   * simply could not prove it yet - so they are excluded from the drift figures rather
   * than counted as drift.
   */
  skippedBusy: number;
  /** Repairs skipped because another instance holds the per-section lease. */
  skippedLeased: number;
  /** `unavailable` means Redis was down: Mongo was repaired, the gate was not. */
  redis: "read" | "unavailable";
  /** Held for the duration of the pass; a lease is what makes two instances safe. */
  durationMs: number;
  startedAt: string;
}
