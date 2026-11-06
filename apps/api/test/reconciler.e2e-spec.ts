/**
 * The reconciler's own gate.
 *
 * The invariant suite proves the claim path never oversells while nothing crashes. This
 * proves the other half of ADR-0002: that a counter left wrong by a crash is repaired â€”
 * and, more importantly, that the repair is never applied to a section a claim is
 * currently holding. The dangerous direction is not "drift survives"; it is "the
 * reconciler reclaims a seat that a live claim already took", which would oversell.
 *
 *   pnpm --filter @seatlock/api test:reconciler
 */
import { INestApplication } from "@nestjs/common";
import { getModelToken } from "@nestjs/mongoose";
import { Test } from "@nestjs/testing";
import { Model, Types } from "mongoose";
import type Redis from "ioredis";

process.env.SEAT_STRATEGY = "v2";
process.env.SEAT_FAIL_MODE = "open";
// Short quiet window: the tests do in milliseconds what a crash does in a second.
process.env.RECONCILE_QUIESCENCE_MS = "300";
process.env.RECONCILE_INTERVAL_MS = "600000";

import { AppModule } from "../src/app.module";
import { REDIS } from "../src/infra/redis.module";
import { MetricsService } from "../src/infra/metrics.module";
import {
  Registration,
  RegistrationDocument,
} from "../src/registrations/registration.schema";
import { Section, SectionDocument } from "../src/sections/section.schema";
import { ReconcilerService } from "../src/reconciler/reconciler.service";

jest.setTimeout(120_000);

let app: INestApplication;
let reconciler: ReconcilerService;
let metrics: MetricsService;
let redis: Redis;
let sections: Model<SectionDocument>;
let registrations: Model<RegistrationDocument>;
let created: Types.ObjectId[] = [];

beforeAll(async () => {
  process.env.SEAT_STRATEGY = "v2";
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  app = moduleRef.createNestApplication();
  // Boot runs the full rebuild, which is itself part of what is under test.
  await app.init();

  reconciler = app.get(ReconcilerService);
  metrics = app.get(MetricsService);
  redis = app.get(REDIS) as Redis;
  sections = app.get<Model<SectionDocument>>(getModelToken(Section.name));
  registrations = app.get<Model<RegistrationDocument>>(
    getModelToken(Registration.name),
  );
});

afterEach(async () => {
  if (created.length > 0) {
    await registrations.deleteMany({ sectionId: { $in: created } });
    await sections.deleteMany({ _id: { $in: created } });
    for (const id of created) {
      await redis.del(
        `seatlock:seat:${String(id)}`,
        `seatlock:seat:capacity:${String(id)}`,
        `seatlock:reconcile:${String(id)}`,
      );
    }
    created = [];
  }
});

afterAll(async () => {
  await app?.close();
});

/** A section plus `active` registrations, with the counter set to whatever we tell it. */
async function fixture(options: {
  capacity: number;
  counter: number;
  active: number;
  /** How long ago a claim last touched the counter. 0 = a claim is in flight right now. */
  touchedMsAgo: number;
}) {
  const section = await sections.create({
    courseId: new Types.ObjectId(),
    termId: new Types.ObjectId(),
    instructor: "reconciler-harness",
    capacity: options.capacity,
    seatsBooked: options.counter,
    hot: false,
  });
  const id = section._id as Types.ObjectId;
  created.push(id);

  if (options.active > 0) {
    await registrations.create(
      Array.from({ length: options.active }, () => ({
        studentId: new Types.ObjectId(),
        sectionId: id,
        termId: new Types.ObjectId(),
        status: "active" as const,
      })),
    );
  }

  // Direct collection write: the model's timestamps would overwrite what we set.
  await sections.collection.updateOne(
    { _id: id },
    { $set: { updatedAt: new Date(Date.now() - options.touchedMsAgo) } },
  );

  return { id, sectionId: String(id) };
}

async function readCounter(id: Types.ObjectId): Promise<number> {
  const doc = await sections.findById(id, { seatsBooked: 1 }).lean();
  return doc?.seatsBooked ?? -1;
}

async function counterFor(key: string): Promise<string> {
  const rendered = await metrics.render();
  const match = rendered.match(new RegExp(`^${key}\\s+(\\d+)`, "m"));
  return match?.[1] ?? "0";
}

describe("reconciler", () => {
  it("closes a crash leak: a held seat with no row is given back", async () => {
    // ADR-0002's leak exactly: the guard incremented the counter, the process died before
    // the insert, so the counter is one higher than the rows and the section reads full.
    const { id, sectionId } = await fixture({
      capacity: 5,
      counter: 5,
      active: 4,
      touchedMsAgo: 30_000,
    });

    const report = await reconciler.run("sweep");

    expect(report.mode).toBe("sweep");
    expect(report.repairedSections).toBeGreaterThanOrEqual(1);
    expect(report.seatsBookedDrift).toBeGreaterThanOrEqual(1);
    expect(await readCounter(id)).toBe(4);

    // The gate must agree with the repaired counter, or the section stays "full" in Redis.
    expect(await redis.get(`seatlock:seat:${sectionId}`)).toBe("1");
    expect(await counterFor('reconcile_repairs_total{store="mongo"}')).not.toBe("0");
  });

  it("never reclaims a seat while a claim may still be holding it", async () => {
    // A claim has incremented the counter and not yet inserted. Identical on the wire to
    // the leak above; the only difference is that it happened 0 ms ago. Reclaiming this
    // seat is the one repair that could oversell, so a sweep must leave it alone.
    const { id } = await fixture({
      capacity: 3,
      counter: 3,
      active: 2,
      touchedMsAgo: 0,
    });

    const during = await reconciler.run("sweep");
    expect(during.skippedBusy).toBeGreaterThanOrEqual(1);
    expect(await readCounter(id)).toBe(3);

    // Age it past the quiet window: the claim never inserted, so now it is drift.
    await sections.collection.updateOne(
      { _id: id },
      { $set: { updatedAt: new Date(Date.now() - 10_000) } },
    );

    const after = await reconciler.run("sweep");
    expect(after.repairedSections).toBeGreaterThanOrEqual(1);
    expect(await readCounter(id)).toBe(2);
  });

  it("raises a counter that is too low immediately, busy or not", async () => {
    // The counter being low is the oversell direction, so quiescence does not apply:
    // repairing it can only make the guard stricter.
    const { id } = await fixture({
      capacity: 10,
      counter: 1,
      active: 3,
      touchedMsAgo: 0,
    });

    await reconciler.run("sweep");
    expect(await readCounter(id)).toBe(3);
  });

  it("skips a section another pass holds the lease on", async () => {
    const { id, sectionId } = await fixture({
      capacity: 2,
      counter: 2,
      active: 0,
      touchedMsAgo: 60_000,
    });
    await redis.set(`seatlock:reconcile:${sectionId}`, "other-instance", "PX", 5_000);

    const report = await reconciler.run("sweep");

    expect(report.skippedLeased).toBeGreaterThanOrEqual(1);
    expect(await readCounter(id)).toBe(2);
  });

  it("is idempotent: a second pass finds nothing to do", async () => {
    const { id } = await fixture({
      capacity: 4,
      counter: 4,
      active: 2,
      touchedMsAgo: 30_000,
    });

    const first = await reconciler.run("sweep");
    expect(first.repairedSections).toBeGreaterThanOrEqual(1);
    expect(await readCounter(id)).toBe(2);

    const second = await reconciler.run("sweep");
    expect(second.seatsBookedDrift).toBe(0);
    expect(second.repairedSections).toBe(0);
    expect(await readCounter(id)).toBe(2);
  });

  it("boot mode repairs a leak that is only milliseconds old", async () => {
    // The crash case, one restart later. Boot may not wait for a quiet window: it is the
    // process that just died and came back, so nothing of its own is in flight, and
    // registration traffic is not served until this pass returns.
    const { id } = await fixture({
      capacity: 2,
      counter: 2,
      active: 1,
      touchedMsAgo: 0,
    });

    const report = await reconciler.run("boot");
    expect(report.mode).toBe("boot");
    expect(await readCounter(id)).toBe(1);
  });
});
