/**
 * The invariants from PLAN §4.3 — the test suite every version (V0…V2) must pass.
 *
 * These run against a real app instance, a real Mongo replica set and a real Redis,
 * because the whole point of the project is what the storage engines do under
 * concurrency. Mocking any of them would test nothing.
 *
 * Tokens are minted directly with the app's JwtService instead of logging in: bcrypt
 * would add seconds of setup and has nothing to do with the race being measured.
 *
 *   pnpm --filter @seatlock/api test:invariants            # strategy from SEAT_STRATEGY
 *
 * Expected on V0: RED. That is the Week-1 gate (one seat, K concurrent → more than one
 * winner). V1 turns the same file green without editing a single assertion.
 */
import { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { JwtService } from "@nestjs/jwt";
import { getModelToken } from "@nestjs/mongoose";
import { Test } from "@nestjs/testing";
import { Model, Types } from "mongoose";
import { API_PREFIX, SEAT_STRATEGIES, SeatStrategy } from "@seatlock/shared";
import { AppModule } from "../src/app.module";
import {
  Registration,
  RegistrationDocument,
} from "../src/registrations/registration.schema";
import { Section, SectionDocument } from "../src/sections/section.schema";

jest.setTimeout(180_000);

const strategy = (process.env.SEAT_STRATEGY ?? "v0") as SeatStrategy;
if (!SEAT_STRATEGIES.includes(strategy)) {
  throw new Error(`SEAT_STRATEGY must be one of ${SEAT_STRATEGIES.join("|")}`);
}

interface Observation {
  capacity: number;
  students: number;
  created: number;
  conflict: number;
  other: number;
  retries: number;
  active: number;
  seatsBooked: number;
  oversell: number;
}

let app: INestApplication;
let baseUrl: string;
let jwt: JwtService;
let accessSecret: string;
let sections: Model<SectionDocument>;
let registrations: Model<RegistrationDocument>;
const createdSections: Types.ObjectId[] = [];

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule],
  }).compile();

  app = moduleRef.createNestApplication();
  app.setGlobalPrefix(API_PREFIX);
  // Explicit IPv4: the herd opens hundreds of sockets at once.
  await app.listen(0, "127.0.0.1");

  const address = app.getHttpServer().address();
  baseUrl = `http://127.0.0.1:${address.port}/${API_PREFIX}`;
  jwt = app.get(JwtService);
  accessSecret = app.get(ConfigService).getOrThrow<string>("JWT_ACCESS_SECRET");
  sections = app.get<Model<SectionDocument>>(getModelToken(Section.name));
  registrations = app.get<Model<RegistrationDocument>>(
    getModelToken(Registration.name),
  );
});

afterAll(async () => {
  if (createdSections.length) {
    await registrations.deleteMany({ sectionId: { $in: createdSections } });
    await sections.deleteMany({ _id: { $in: createdSections } });
  }
  await app?.close();
});

/** A throwaway section. The claim path never resolves the course/term refs. */
async function makeSection(capacity: number): Promise<string> {
  const doc = await sections.create({
    courseId: new Types.ObjectId(),
    termId: new Types.ObjectId(),
    instructor: "invariant-harness",
    capacity,
    seatsBooked: 0,
    hot: true,
  });
  createdSections.push(doc._id);
  return doc.id;
}

function tokenFor(sub: string): string {
  return jwt.sign({ sub, role: "student" }, { secret: accessSecret, expiresIn: "1h" });
}

async function claim(
  token: string,
  sectionId: string,
  stats: { retries: number },
  idempotencyKey?: string,
): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${baseUrl}/registrations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          sectionId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        }),
      });
      // Drain so the socket is reusable; the status is all we need.
      await res.arrayBuffer();
      return res.status;
    } catch (err) {
      // Windows resets connections that arrive faster than its accept queue drains.
      // ECONNREFUSED means the request never reached the server, so retrying cannot
      // manufacture a second claim — it only lets the herd finish arriving.
      const cause = (err as { cause?: { code?: string } }).cause;
      if (cause?.code !== "ECONNREFUSED" || attempt >= 4) throw err;
      stats.retries++;
      await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
    }
  }
}

/**
 * Fire K distinct students at one section simultaneously and observe what landed.
 * Distinct identities are mandatory: the (studentId, sectionId) unique index would
 * otherwise mask the race by rejecting duplicates before capacity ever matters.
 */
async function race(sectionId: string, students: number): Promise<Observation> {
  const tokens = Array.from({ length: students }, () =>
    tokenFor(new Types.ObjectId().toHexString()),
  );

  const stats = { retries: 0 };
  const statuses = await Promise.all(
    tokens.map((t) => claim(t, sectionId, stats)),
  );

  const section = await sections.findById(sectionId).lean();
  const active = await registrations.countDocuments({
    sectionId: new Types.ObjectId(sectionId),
    status: "active",
  });

  return {
    capacity: section.capacity,
    students,
    created: statuses.filter((s) => s === 201).length,
    conflict: statuses.filter((s) => s === 409).length,
    other: statuses.filter((s) => s !== 201 && s !== 409).length,
    retries: stats.retries,
    active,
    seatsBooked: section.seatsBooked,
    oversell: Math.max(0, active - section.capacity),
  };
}

/**
 * Shared assertions. Thrown as one message so a red run reads as the finding, not as
 * five separate Jest diffs.
 */
function expectInvariants(observed: Observation, expectedCreated: number): void {
  const summary = `[${strategy}] ${JSON.stringify(observed)}`;
  const failures: string[] = [];

  if (observed.other !== 0) {
    failures.push(
      `${observed.other} requests were neither 201 nor 409 (5xx or transport error)`,
    );
  }
  if (observed.active > observed.capacity) {
    failures.push(
      `SAFETY violated: ${observed.active} active > ${observed.capacity} capacity (oversell ${observed.oversell})`,
    );
  }
  if (observed.created !== expectedCreated) {
    failures.push(
      `expected exactly ${expectedCreated} created, got ${observed.created}`,
    );
  }
  if (observed.conflict !== observed.students - expectedCreated) {
    failures.push(
      `expected ${observed.students - expectedCreated} conflicts, got ${observed.conflict}`,
    );
  }

  if (failures.length) {
    throw new Error(`Invariant failure ${summary}\n  - ${failures.join("\n  - ")}`);
  }
}

describe(`invariants (${strategy})`, () => {
  it("exactly-one-winner: 1 seat, 300 concurrent students → exactly 1 success", async () => {
    const sectionId = await makeSection(1);
    const observed = await race(sectionId, 300);
    // eslint-disable-next-line no-console
    console.log("exactly-one-winner", observed);

    expectInvariants(observed, 1);
    expect(observed.seatsBooked).toBe(1);
  });

  it("fill: 50 seats, 300 concurrent students → exactly 50 success, no oversell", async () => {
    const sectionId = await makeSection(50);
    const observed = await race(sectionId, 300);
    // eslint-disable-next-line no-console
    console.log("fill", observed);

    expectInvariants(observed, 50);
    expect(observed.seatsBooked).toBe(50);
  });

  it("idempotency: one key fired 50x → one row, one seat, same answer", async () => {
    const sectionId = await makeSection(50);
    const token = tokenFor(new Types.ObjectId().toHexString());
    const idempotencyKey = new Types.ObjectId().toHexString();
    const stats = { retries: 0 };

    const statuses = await Promise.all(
      Array.from({ length: 50 }, () =>
        claim(token, sectionId, stats, idempotencyKey),
      ),
    );

    const section = await sections.findById(sectionId).lean();
    const rows = await registrations
      .find({ sectionId: new Types.ObjectId(sectionId), status: "active" })
      .lean();

    const observed = {
      requests: statuses.length,
      created: statuses.filter((s) => s === 201).length,
      conflict: statuses.filter((s) => s === 409).length,
      other: statuses.filter((s) => s !== 201 && s !== 409).length,
      retries: stats.retries,
      rows: rows.length,
      seatsBooked: section.seatsBooked,
    };
    // eslint-disable-next-line no-console
    console.log("idempotency", observed);

    // A replay is not a conflict: the caller asked the same question twice.
    expect(observed.created).toBe(50);
    expect(observed.rows).toBe(1);
    // The counter must not be inflated by the 49 replays that were rolled back.
    expect(observed.seatsBooked).toBe(1);
  });

  /**
   * Read-back. The claim paths always pass `new Types.ObjectId(...)` explicitly, so they
   * survive a schema that cannot cast; the read path does not — it queries with the JWT's
   * `sub`, a plain hex string. That asymmetry let a Mixed-typed `studentId` return [] for
   * a student who was demonstrably registered. This test is the guard on the read side.
   */
  it("read-back: GET /registrations/mine shows the claim, scoped to that student", async () => {
    const mySection = await makeSection(5);
    const otherSection = await makeSection(5);
    const me = new Types.ObjectId().toHexString();
    const other = new Types.ObjectId().toHexString();
    const stats = { retries: 0 };

    expect(await claim(tokenFor(me), mySection, stats)).toBe(201);
    expect(await claim(tokenFor(other), otherSection, stats)).toBe(201);

    const res = await fetch(`${baseUrl}/registrations/mine`, {
      headers: { authorization: `Bearer ${tokenFor(me)}` },
    });
    const rows = (await res.json()) as Array<{
      sectionId: string;
      status: string;
    }>;

    const observed = {
      status: res.status,
      rows: rows.length,
      sectionId: rows[0]?.sectionId,
      statuses: rows.map((r) => r.status),
    };
    // eslint-disable-next-line no-console
    console.log("read-back", observed);

    expect(res.status).toBe(200);
    // Exactly one row: mine, not the other student's.
    expect(rows).toHaveLength(1);
    expect(rows[0].sectionId).toBe(mySection);
    expect(rows[0].status).toBe("active");
  });
});
