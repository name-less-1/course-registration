import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { MongooseModule } from "@nestjs/mongoose";
import { validateEnv } from "./config/env";
import { RedisModule } from "./infra/redis.module";
import { MetricsModule } from "./infra/metrics.module";
import { InFlightModule } from "./infra/in-flight.module";
import { HealthController } from "./health/health.controller";
import { AuthModule } from "./auth/auth.module";
import { CoursesModule } from "./courses/courses.module";
import { SectionsModule } from "./sections/sections.module";
import { RegistrationModule } from "./registrations/registration.module";
import { TermsModule } from "./terms/terms.module";
import { ReconcilerModule } from "./reconciler/reconciler.module";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateEnv,
      // Running from apps/api: the shared .env lives at the workspace root.
      envFilePath: ["../../.env", ".env"],
    }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.getOrThrow<string>("MONGO_URI"),
      }),
    }),
    RedisModule,
    MetricsModule,
    InFlightModule,
    AuthModule,
    CoursesModule,
    SectionsModule,
    RegistrationModule,
    TermsModule,
    ReconcilerModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
