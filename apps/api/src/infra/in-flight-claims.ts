import { Injectable } from "@nestjs/common";
import { MetricsService } from "./metrics.module";

/**
 * Which sections this process is executing a claim against, right now.
 *
 * The reconciler's quiet window is a *time* proxy for "no claim is in flight on this
 * section". That proxy is only as good as the latency it was tuned against: a claim whose
 * guard has incremented the counter but whose insert is still queued looks exactly like a
 * leaked seat once RECONCILE_QUIESCENCE_MS has passed. On the ramp profile the queue is
 * longer than the window (p99 7.4 s against a 5 s window), so a sweep would count the rows
 * that exist, lower the counter to that count, and hand the still-inserting claim's seat to
 * the next caller - an oversell caused by the component that exists to prevent oversell.
 *
 * The fact the window was approximating is available exactly, in this process, so it is
 * recorded exactly: `claim()` enters here before it touches a document and leaves in a
 * `finally` once the row is committed or the seat given back. A section with a non-zero
 * count is `busy`, and a sweep declines to rewrite anything derived from a count taken
 * while it was busy.
 *
 * Scope, stated rather than assumed: the gauge is per process. A section held by another
 * instance is invisible here, which is why the quiet window and the per-section lease stay
 * in place as the cross-process guards, and why the deployment runs one API instance.
 *
 * There are two ways a count taken at t can be short, and both are recorded because
 * "in flight" alone only covers one of them:
 *
 *   in flight now      the claim has written its counter but not its row yet
 *   finished since t   the claim completed after the count was taken, so its row may have
 *                      landed after the read even though it is not busy any more
 *
 * `settledSince()` answers both: nothing running, and nothing finished since the snapshot.
 */
@Injectable()
export class InFlightClaims {
  /** sectionId -> claims currently executing for it in this process. */
  private readonly bySection = new Map<string, number>();
  /**
   * sectionId -> claims that have *finished* on it, monotonically. A count taken by a
   * reader is only valid if nothing finished on that section between the count and the
   * write: a claim that finished is no longer in flight, but its row may have landed after
   * the count was taken, which makes the count short by exactly one seat.
   */
  private readonly completions = new Map<string, number>();
  private claims = 0;

  constructor(private readonly metrics: MetricsService) {}

  /**
   * Call before the claim's first write. Must be paired with `exit` in a `finally`:
   * an entry that is never cleared would make its section permanently unrepairable.
   */
  enter(sectionId: string): void {
    this.bySection.set(sectionId, (this.bySection.get(sectionId) ?? 0) + 1);
    this.claims += 1;
    this.metrics.claimsInFlight.set(this.claims);
  }

  exit(sectionId: string): void {
    const current = this.bySection.get(sectionId) ?? 0;
    if (current <= 1) this.bySection.delete(sectionId);
    else this.bySection.set(sectionId, current - 1);
    this.completions.set(sectionId, (this.completions.get(sectionId) ?? 0) + 1);
    this.claims = Math.max(0, this.claims - 1);
    this.metrics.claimsInFlight.set(this.claims);
  }

  /** True while a claim for this section is running in this process. */
  isBusy(sectionId: string): boolean {
    return (this.bySection.get(sectionId) ?? 0) > 0;
  }

  /**
   * Take this *before* reading a count. A copy, not a view: the answer has to be what the
   * map said at the moment the count started.
   */
  completionsBySection(): Map<string, number> {
    return new Map(this.completions);
  }

  /**
   * The question a repair should ask: has this section been still since the count was
   * taken, and is it still now? Both halves matter - a claim can finish between them
   * without ever overlapping the repair.
   */
  settledSince(sectionId: string, snapshot: Map<string, number>): boolean {
    return (
      !this.isBusy(sectionId) &&
      (this.completions.get(sectionId) ?? 0) === (snapshot.get(sectionId) ?? 0)
    );
  }

  get inFlight(): number {
    return this.claims;
  }
}
