import {
  APIResponse,
  expect,
  request as playwrightRequest,
  test as base,
} from "@playwright/test";
import { Db, MongoClient, ObjectId } from "mongodb";
import { MONGO_URI, openTerm } from "./support/mongo";

export const PASSWORD = "e2e-password-123";

const BASE_URL = process.env.E2E_BASE_URL ?? "http://127.0.0.1:3000";

export interface TestUser {
  email: string;
  password: string;
}

export interface FixtureSection {
  code: string;
  sectionId: string;
}

interface Tracker {
  courses: ObjectId[];
  sections: ObjectId[];
  emails: string[];
}

function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 8);
}

/**
 * Fixtures that own their data.
 *
 * Each test creates the section it claims and the account that claims it, then the
 * tracker deletes exactly those documents â€” including registrations, which the claim
 * path creates and would otherwise accumulate in the seeded dataset.
 */
export const test = base.extend<{
  db: Db;
  tracker: Tracker;
  makeSection: (options: { capacity: number; label: string }) => Promise<FixtureSection>;
  makeEmail: (label: string) => string;
  makeUser: (label: string) => Promise<TestUser>;
  claimAs: (user: TestUser, sectionId: string) => Promise<APIResponse>;
}>({
  db: async ({}, use) => {
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
    await client.connect();
    try {
      await use(client.db());
    } finally {
      await client.close();
    }
  },

  tracker: async ({ db }, use) => {
    const tracker: Tracker = { courses: [], sections: [], emails: [] };
    await use(tracker);

    if (tracker.emails.length > 0) {
      await db.collection("users").deleteMany({ email: { $in: tracker.emails } });
    }
    if (tracker.sections.length > 0) {
      await db
        .collection("registrations")
        .deleteMany({ sectionId: { $in: tracker.sections } });
      await db.collection("sections").deleteMany({ _id: { $in: tracker.sections } });
    }
    if (tracker.courses.length > 0) {
      await db.collection("courses").deleteMany({ _id: { $in: tracker.courses } });
    }
  },

  makeSection: async ({ db, tracker }, use) => {
    await use(async ({ capacity, label }) => {
      const term = await openTerm(db);
      const code = `E2E${uniqueSuffix()}`;

      const course = await db.collection("courses").insertOne({
        code,
        title: `Fixture: ${label}`,
        credits: 3,
        department: "Computer Science",
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      tracker.courses.push(course.insertedId);

      const section = await db.collection("sections").insertOne({
        courseId: course.insertedId,
        termId: term._id,
        instructor: "Dr. Fixture",
        // Inside the timetable's 08:00-18:00 window, on a day the seed leaves free at
        // that hour, so a claimed seat must show up as a block.
        schedule: { days: ["Fri"], start: "08:00", end: "09:00", room: "E2E" },
        capacity,
        seatsBooked: 0,
        hot: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      tracker.sections.push(section.insertedId);

      return { code, sectionId: section.insertedId.toHexString() };
    });
  },

  makeEmail: async ({ tracker }, use) => {
    // Tracked but not created: the signup test makes the account through the form.
    await use((label) => {
      const email = `e2e-${label}-${uniqueSuffix()}@seatlock.test`.toLowerCase();
      tracker.emails.push(email);
      return email;
    });
  },

  makeUser: async ({ tracker }, use) => {
    await use(async (label) => {
      const email = `e2e-${label}-${uniqueSuffix()}@seatlock.test`.toLowerCase();
      const context = await playwrightRequest.newContext({ baseURL: BASE_URL });
      try {
        const response = await context.post("/api/v1/auth/signup", {
          data: { email, password: PASSWORD },
        });
        expect(response.status(), "fixture signup").toBe(201);
      } finally {
        await context.dispose();
      }
      tracker.emails.push(email);
      return { email, password: PASSWORD };
    });
  },

  claimAs: async ({}, use) => {
    await use(async (user, sectionId) => {
      const context = await playwrightRequest.newContext({ baseURL: BASE_URL });
      try {
        const login = await context.post("/api/v1/auth/login", {
          data: { email: user.email, password: user.password },
        });
        expect(login.ok(), "fixture login").toBeTruthy();
        return await context.post("/api/v1/registrations", {
          data: { sectionId, idempotencyKey: crypto.randomUUID() },
        });
      } finally {
        await context.dispose();
      }
    });
  },
});

export { expect };
