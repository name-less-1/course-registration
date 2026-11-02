/**
 * Seed script — 10k students, 200 sections, 80/20 hot skew (README §7.1).
 *
 * Deterministic: the same SEED gives the same dataset, so every version is measured
 * against identical data. Run with: pnpm seed
 *
 * Prints the hot-section ids and the 1-seat race section id for the k6 profiles.
 */
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { User, UserSchema } from "../users/user.schema";
import { Term, TermSchema } from "../terms/term.schema";
import { Course, CourseSchema } from "../courses/course.schema";
import { Section, SectionSchema } from "../sections/section.schema";
import {
  Registration,
  RegistrationSchema,
} from "../registrations/registration.schema";

const MONGO_URI =
  process.env.MONGO_URI ??
  "mongodb://localhost:27017/seatlock?replicaSet=rs0&directConnection=true";
const SEED = Number(process.env.SEED ?? 42);
const STUDENTS = Number(process.env.STUDENTS ?? 10_000);

/** mulberry32 — tiny deterministic PRNG. */
function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = makeRng(SEED);
const randInt = (min: number, max: number) =>
  Math.floor(rng() * (max - min + 1)) + min;

const DEPARTMENTS = [
  "Computer Science",
  "Mathematics",
  "Physics",
  "Economics",
  "History",
  "Biology",
  "Philosophy",
  "Sociology",
];
const INSTRUCTORS = [
  "Dr. A. Igarashi",
  "Prof. M. Okafor",
  "Dr. L. Petrova",
  "Prof. S. Haddad",
  "Dr. R. Nakamura",
  "Prof. E. Brandt",
  "Dr. K. Mensah",
  "Prof. J. Silva",
];
const DAYS = [["Mon", "Wed"], ["Tue", "Thu"], ["Mon", "Wed", "Fri"], ["Wed"]];

async function main() {
  console.log(`connecting to ${MONGO_URI}`);
  await mongoose.connect(MONGO_URI);

  const UserModel = mongoose.model(User.name, UserSchema);
  const TermModel = mongoose.model(Term.name, TermSchema);
  const CourseModel = mongoose.model(Course.name, CourseSchema);
  const SectionModel = mongoose.model(Section.name, SectionSchema);
  const RegistrationModel = mongoose.model(
    Registration.name,
    RegistrationSchema,
  );

  const collections = await mongoose.connection.db
    ?.listCollections()
    .toArray();
  for (const c of collections ?? []) {
    await mongoose.connection.db?.dropCollection(c.name);
  }
  const models = [UserModel, TermModel, CourseModel, SectionModel, RegistrationModel];
  for (const model of models) await model.createIndexes();

  // ---- Term ---------------------------------------------------------------
  const now = new Date();
  const term = await TermModel.create({
    name: "Fall 2026",
    registrationOpensAt: new Date(now.getTime() - 24 * 3600 * 1000),
    registrationClosesAt: new Date(now.getTime() + 30 * 24 * 3600 * 1000),
  });

  // ---- Courses (40) -------------------------------------------------------
  const courses = await CourseModel.insertMany(
    Array.from({ length: 40 }, (_, i) => ({
      code: `${DEPARTMENTS[i % DEPARTMENTS.length].slice(0, 2).toUpperCase()}${101 + i}`,
      title: `Introduction to ${DEPARTMENTS[i % DEPARTMENTS.length]} ${i + 1}`,
      credits: randInt(2, 4),
      department: DEPARTMENTS[i % DEPARTMENTS.length],
    })),
  );

  // The 1-seat cannon: a single section reserved for exactly-one-winner tests.
  const raceCourse = await CourseModel.create({
    code: "RACE101",
    title: "Exactly One Winner",
    credits: 1,
    department: "Computer Science",
  });

  // ---- Sections (200 + 1 race section) ------------------------------------
  const sectionDocs: Record<string, unknown>[] = [];
  for (let i = 0; i < 200; i++) {
    const course = courses[i % courses.length];
    // 5% hot sections (README §7.1): index % 20 === 0 → exactly 10.
    const hot = i % 20 === 0;
    sectionDocs.push({
      courseId: course._id,
      termId: term._id,
      instructor: INSTRUCTORS[i % INSTRUCTORS.length],
      schedule: {
        days: DAYS[i % DAYS.length],
        start: `${8 + (i % 8)}:00`,
        end: `${9 + (i % 8)}:30`,
        room: `B${100 + i}`,
      },
      capacity: hot ? randInt(20, 60) : randInt(20, 120),
      seatsBooked: 0,
      hot,
    });
  }
  sectionDocs.push({
    courseId: raceCourse._id,
    termId: term._id,
    instructor: "Dr. A. Igarashi",
    schedule: { days: ["Fri"], start: "17:00", end: "18:00", room: "RACE" },
    capacity: 1,
    seatsBooked: 0,
    hot: false,
  });
  const sections = await SectionModel.insertMany(sectionDocs);
  const hotIds = sections.filter((s) => s.hot).map((s) => s.id);
  const raceSection = sections[sections.length - 1];

  // ---- Users: demo accounts + 10k students ---------------------------------
  const demoPassword = await bcrypt.hash("seatlock123", 10);
  const loadPassword = await bcrypt.hash("password123", 10);

  const demoUsers = [
    { email: "student@seatlock.test", role: "student", studentId: "S1000001", priorityTier: 2 },
    { email: "registrar@seatlock.test", role: "registrar", studentId: undefined, priorityTier: 0 },
    { email: "admin@seatlock.test", role: "admin", studentId: undefined, priorityTier: 0 },
  ].map((u) => ({ ...u, passwordHash: demoPassword }));

  const students = Array.from({ length: STUDENTS }, (_, i) => ({
    email: `student${i}@seatlock.test`,
    passwordHash: loadPassword,
    role: "student" as const,
    studentId: `S${2_000_000 + i}`,
    priorityTier: randInt(0, 2),
  }));

  await UserModel.insertMany([...demoUsers, ...students], { ordered: false });

  console.log("\nSeed complete");
  console.log(`  term:          ${term.name} (${term.id})`);
  console.log(`  courses:       ${courses.length + 1}`);
  console.log(`  sections:      ${sections.length} (hot: ${hotIds.length})`);
  console.log(`  users:         ${demoUsers.length + students.length}`);
  console.log(`  demo login:    student@seatlock.test / seatlock123`);
  console.log(`  load login:    student0..${STUDENTS - 1}@seatlock.test / password123`);
  console.log(`  race section:  ${raceSection.id} (capacity 1)`);
  console.log(`  hot sections:  ${hotIds.join(",")}`);

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
