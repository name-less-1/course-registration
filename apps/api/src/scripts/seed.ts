/**
 * Seed script — 10k students, 200 sections, 80/20 hot skew (PLAN §7.1).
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
  "mongodb://127.0.0.1:27018/seatlock?replicaSet=rs0&directConnection=true";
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

/**
 * A catalogue that reads like one. The generated version ("Introduction to History 12")
 * made every screenshot look synthetic, which is a bad trade for a demo surface — the
 * data is the same shape, only the strings are real.
 *
 * Kept: 40 courses, 5 sections each, the 80/20 hot skew, the 1-seat race section.
 * Not kept: the random credits — a 2-credit "Operating Systems" is the kind of detail
 * that quietly signals the dataset was fabricated.
 */
const COURSES = [
  { code: "CS201", title: "Data Structures and Algorithms", department: "Computer Science", credits: 4 },
  { code: "CS301", title: "Operating Systems", department: "Computer Science", credits: 4 },
  { code: "CS342", title: "Database Systems", department: "Computer Science", credits: 3 },
  { code: "CS355", title: "Distributed Systems", department: "Computer Science", credits: 3 },
  { code: "CS372", title: "Machine Learning", department: "Computer Science", credits: 3 },

  { code: "MA102", title: "Calculus II", department: "Mathematics", credits: 4 },
  { code: "MA204", title: "Probability and Statistics", department: "Mathematics", credits: 4 },
  { code: "MA221", title: "Linear Algebra", department: "Mathematics", credits: 3 },
  { code: "MA310", title: "Numerical Methods", department: "Mathematics", credits: 3 },
  { code: "MA402", title: "Real Analysis", department: "Mathematics", credits: 4 },

  { code: "PH101", title: "Mechanics", department: "Physics", credits: 4 },
  { code: "PH210", title: "Electromagnetism", department: "Physics", credits: 4 },
  { code: "PH233", title: "Thermal Physics", department: "Physics", credits: 3 },
  { code: "PH301", title: "Quantum Mechanics I", department: "Physics", credits: 4 },
  { code: "PH340", title: "Solid State Physics", department: "Physics", credits: 3 },

  { code: "EC101", title: "Principles of Microeconomics", department: "Economics", credits: 4 },
  { code: "EC102", title: "Principles of Macroeconomics", department: "Economics", credits: 4 },
  { code: "EC210", title: "Intermediate Microeconomics", department: "Economics", credits: 3 },
  { code: "EC305", title: "Econometrics", department: "Economics", credits: 4 },
  { code: "EC412", title: "Development Economics", department: "Economics", credits: 3 },

  { code: "HI105", title: "World History to 1500", department: "History", credits: 3 },
  { code: "HI210", title: "Modern South Asia", department: "History", credits: 3 },
  { code: "HI236", title: "Empires and Colonies", department: "History", credits: 3 },
  { code: "HI318", title: "History of Science", department: "History", credits: 3 },
  { code: "HI401", title: "Historiography", department: "History", credits: 4 },

  { code: "BI101", title: "Cell Biology", department: "Biology", credits: 4 },
  { code: "BI210", title: "Genetics", department: "Biology", credits: 4 },
  { code: "BI245", title: "Ecology", department: "Biology", credits: 3 },
  { code: "BI320", title: "Molecular Biology", department: "Biology", credits: 4 },
  { code: "BI350", title: "Neurobiology", department: "Biology", credits: 3 },

  { code: "PL101", title: "Introduction to Philosophy", department: "Philosophy", credits: 3 },
  { code: "PL204", title: "Ethics", department: "Philosophy", credits: 3 },
  { code: "PL216", title: "Logic", department: "Philosophy", credits: 4 },
  { code: "PL330", title: "Philosophy of Mind", department: "Philosophy", credits: 3 },
  { code: "PL405", title: "Epistemology", department: "Philosophy", credits: 3 },

  { code: "SO101", title: "Introduction to Sociology", department: "Sociology", credits: 3 },
  { code: "SO212", title: "Social Stratification", department: "Sociology", credits: 3 },
  { code: "SO230", title: "Urban Sociology", department: "Sociology", credits: 3 },
  { code: "SO315", title: "Research Methods", department: "Sociology", credits: 4 },
  { code: "SO410", title: "Sociology of Technology", department: "Sociology", credits: 3 },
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
/** One weekly slot per section of a course, so two sections of the same course always clash. */
const SLOTS = [
  { days: ["Mon", "Wed"], start: "09:00", end: "10:30" },
  { days: ["Tue", "Thu"], start: "11:00", end: "12:30" },
  { days: ["Mon", "Wed", "Fri"], start: "14:00", end: "15:00" },
  { days: ["Wed"], start: "16:00", end: "18:00" },
  { days: ["Fri"], start: "10:00", end: "12:00" },
];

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
    COURSES,
  );

  // The 1-seat cannon: a single section reserved for exactly-one-winner tests.
  const raceCourse = await CourseModel.create({
    code: "RACE101",
    title: "Exactly One Winner",
    credits: 1,
    department: "Computer Science",
  });

  // ---- Sections (200 + 1 race section) ------------------------------------
  // Every course gets one section in each weekly slot; every fourth course has a hot
  // (high-demand) section, which spreads the 80/20 skew across the catalogue instead of
  // piling all ten onto two courses.
  const sectionDocs: Record<string, unknown>[] = [];
  for (let c = 0; c < courses.length; c++) {
    for (let s = 0; s < SLOTS.length; s++) {
      const hot = c % 4 === 0 && s === 0;
      sectionDocs.push({
        courseId: courses[c]._id,
        termId: term._id,
        instructor: INSTRUCTORS[(c + s) % INSTRUCTORS.length],
        schedule: { ...SLOTS[s], room: `B${100 + c * SLOTS.length + s}` },
        capacity: hot ? randInt(20, 60) : randInt(20, 120),
        seatsBooked: 0,
        hot,
      });
    }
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
