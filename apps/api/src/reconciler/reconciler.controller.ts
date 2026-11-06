import { Controller, Get, HttpCode, Post, UseGuards } from "@nestjs/common";
import { JwtAuthGuard } from "../auth/jwt-auth.guard";
import { Roles, RolesGuard } from "../auth/roles.guard";
import { ReconcilerService } from "./reconciler.service";

/**
 * Operating the repair loop: what it last did, and "do it now".
 *
 * The timer is the mechanism; this endpoint is how the timer is *verified*. An operator
 * (or a chaos test) that has just repaired a known leak should not have to wait up to
 * RECONCILE_INTERVAL_MS to find out whether the repair works, and a repair pass that can
 * only be triggered by waiting 30 s is a repair pass nobody watches.
 *
 * Admin only: a full pass reads every section and every active registration, which is a
 * cheap query at this size and an expensive one at a real university's size.
 */
@Controller("reconcile")
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("admin")
export class ReconcilerController {
  constructor(private readonly reconciler: ReconcilerService) {}

  /** Run a pass now and return what it did. */
  @Post()
  @HttpCode(200)
  run() {
    return this.reconciler.run("sweep");
  }

  /** The schedule and the last pass. `last: null` means it has never completed. */
  @Get()
  status() {
    return this.reconciler.status;
  }
}
