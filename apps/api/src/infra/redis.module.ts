import { Global, Module, OnApplicationShutdown } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import Redis from "ioredis";

export const REDIS = Symbol("REDIS");

/** Single shared ioredis connection. The reconnecting connection is fine for claiming. */
@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const client = new Redis(config.getOrThrow<string>("REDIS_URL"), {
          maxRetriesPerRequest: 2,
        });
        client.on("error", (err) => {
          // eslint-disable-next-line no-console
          console.error("redis error:", err.message);
        });
        return client;
      },
    },
  ],
  exports: [REDIS],
})
export class RedisModule implements OnApplicationShutdown {
  constructor(private readonly moduleRef: ModuleRef) {}

  async onApplicationShutdown() {
    const client = this.moduleRef.get<Redis>(REDIS);
    client.disconnect();
  }
}
