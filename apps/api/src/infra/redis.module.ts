import { Global, Logger, Module, OnApplicationShutdown } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ModuleRef } from "@nestjs/core";
import Redis from "ioredis";

export const REDIS = Symbol("REDIS");

/**
 * Log at most one line per event type per window. During an outage ioredis emits an error
 * per reconnect attempt; at that rate `console.error` turns the observer into a second
 * source of load exactly when the process is already saturated.
 */
const LOG_WINDOW_MS = 10_000;

/**
 * Single shared ioredis connection, used for commands. A client in subscriber mode cannot
 * run commands, so SSE/pub-sub will need its own connection when it lands.
 *
 * Logging is per state transition, not per event: one line when it starts failing, one
 * when it reconnects. `err.message` alone is often blank for reconnect failures, so the
 * code and the target are included.
 */
@Global()
@Module({
  providers: [
    {
      provide: REDIS,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const logger = new Logger("Redis");
        const url = config.getOrThrow<string>("REDIS_URL");
        const target = url.replace(/\/\/[^@]*@/, "//***@");
        const lastLogged = new Map<string, number>();

        const logThrottled = (event: string, line: string) => {
          const now = Date.now();
          const previous = lastLogged.get(event) ?? 0;
          if (now - previous < LOG_WINDOW_MS) return;
          lastLogged.set(event, now);
          logger.warn(line);
        };

        const client = new Redis(url, { maxRetriesPerRequest: 2 });

        client.on("ready", () => {
          // Every reconnect clears the windows, so the next outage logs immediately.
          lastLogged.clear();
          logger.log(`connected to ${target}`);
        });
        client.on("reconnecting", (delayMs: number) =>
          logThrottled(
            "reconnecting",
            `reconnecting to ${target} in ${delayMs}ms`,
          ),
        );
        client.on("error", (err: Error & { code?: string }) =>
          logThrottled(
            "error",
            `error ${err.code ?? "unknown"}: ${err.message || "(no message)"} - ${target}`,
          ),
        );
        client.on("end", () =>
          logThrottled("end", `connection to ${target} closed`),
        );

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
