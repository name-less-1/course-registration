import { Db, MongoClient, ObjectId } from "mongodb";

/**
 * e2e fixtures talk to Mongo directly, for one reason: the alternative is an admin API
 * that creates sections, and that endpoint exists for registrars, not for tests. Direct
 * inserts also let the fixture own exactly what it created and delete exactly that.
 */
const DEFAULT_URI =
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";

export const MONGO_URI = process.env.MONGO_URI ?? DEFAULT_URI;

export async function withMongo<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 5_000 });
  await client.connect();
  try {
    return await fn(client.db());
  } finally {
    await client.close();
  }
}

export interface OpenTerm {
  _id: ObjectId;
  name: string;
}

/** The term a fixture can claim in: currently open, newest first — the same rule the UI uses. */
export async function openTerm(db: Db): Promise<OpenTerm> {
  const now = new Date();
  const term = await db.collection("terms").findOne(
    {
      registrationOpensAt: { $lte: now },
      registrationClosesAt: { $gte: now },
    },
    { sort: { registrationClosesAt: -1 } },
  );
  if (!term) {
    throw new Error(
      "no open term: run `pnpm seed` or widen the seeded registration window",
    );
  }
  return term as unknown as OpenTerm;
}

export const FIXTURE_CODE = /^E2E/;
export const FIXTURE_EMAIL = /^e2e-/;

/**
 * Removes anything a previous run left behind. A crashed test is not a reason to hand the
 * next reviewer a catalogue with three phantom courses in it.
 */
export async function sweepStaleFixtures(db: Db): Promise<void> {
  const courses = await db.collection("courses").find({ code: FIXTURE_CODE }).toArray();
  if (courses.length > 0) {
    const courseIds = courses.map((course) => course._id);
    const sections = await db
      .collection("sections")
      .find({ courseId: { $in: courseIds } })
      .toArray();
    const sectionIds = sections.map((section) => section._id);
    if (sectionIds.length > 0) {
      await db.collection("registrations").deleteMany({ sectionId: { $in: sectionIds } });
      await db.collection("sections").deleteMany({ _id: { $in: sectionIds } });
    }
    await db.collection("courses").deleteMany({ _id: { $in: courseIds } });
  }
  await db.collection("users").deleteMany({ email: FIXTURE_EMAIL });
}
