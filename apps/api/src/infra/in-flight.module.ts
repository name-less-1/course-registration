import { Global, Module } from "@nestjs/common";
import { MetricsModule } from "./metrics.module";
import { InFlightClaims } from "./in-flight-claims";

/**
 * Global because the two halves of the guarantee live in different modules on purpose:
 * `RegistrationModule` records the gauge, `ReconcilerModule` reads it, and neither should
 * have to depend on the other. There is exactly one instance per process, which is the
 * only scope the gauge can honestly claim.
 */
@Global()
@Module({
  imports: [MetricsModule],
  providers: [InFlightClaims],
  exports: [InFlightClaims],
})
export class InFlightModule {}
