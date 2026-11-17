/**
 * Demo prep: earn the states the UI can only show when the data contains them.
 *
 * A freshly seeded catalogue has 13,493 free seats out of 13,496. That means a demo can
 * show green and nothing else — no amber "few left", no red "full", and no way to reach
 * the `Full` claim path in front of an audience. Half the interface's vocabulary is
 * invisible, and the state most worth demonstrating (the server refusing a claim) cannot
 * be reached at all.
 *
 * It cannot be faked. Writing `seatsBooked` straight into Mongo looks right for a minute
 * and then the reconciler rebuilds the counter from `registrations` (that is its job,
 * ADR-0003) and repairs the fake back to green. The only state that survives a sweep is
 * state that was actually claimed, so this script claims it: every seat below is a real
 * registration held by a seeded student, claimed through the deployed API, under the
 * deployed strategy.
 *
 *   pnpm --filter @seatlock/api demo:prep -- --base https://seatlock-api.onrender.com
 *   ... --full 2 --low 1 --low-seats 2 --course CS201
 *
 * Claims are sequential, not concurrent. Concurrency would not help here: the last seat
 * of the last section is exactly where a race would show, and a demo-prep script that
 * sometimes oversells would become a story about the harness. Sequential means every
 * claim either takes a seat or is truthfully refused.
 *
 * Progress is read back from the API after every claim instead of being counted here. A
 * replay (a retry with the same idempotency key) returns the original row and takes no
 * new seat; arithmetic in this script would count it and drift away from the truth. The
 * counter the browser sees is the only counter that matters.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { API_PREFIX } from "@seatlock/shared";

type Options = {
  base: string;
  full: number;
  low: number;
  lowSeats: number;
  course: string | undefined;
  from: number;
  password: string;
  emailTemplate: string;
};

type Section = {
  id: string;
  course: { code: string; title: string };
  schedule?: { days?: string[]; start?: string; end?: string; room?: string };
  capacity: number;
  seatsBooked: number;
  available: number;
  hot: boolean;
};

type Reply = { status: number; body: unknown; cookie: string };

const DEFAULTS = {
  base: "http://127.0.0.1:3001",
  full: 2,
  low: 1,
  lowSeats: 2,
  from: 0,
  password: "password123",
  emailTemplate: "student{i}@seatlock.test",
};

/** Three claims in a row that move nothing means the student pool is exhausted here. */
const STALL_LIMIT = 3;

function parseArgs(argv: string[]): Options {
  const options: Options = { ...DEFAULTS, course: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    const take = () => {
      if (value === undefined) throw new Error(`${flag} needs a value`);
      i += 1;
      return value;
    };
    switch (flag) {
      case "--base":
        options.base = take().replace(/\/+$/, "");
        break;
      case "--full":
        options.full = Number(take());
        break;
      case "--low":
        options.low = Number(take());
        break;
      case "--low-seats":
        options.lowSeats = Number(take());
        break;
      case "--course":
        options.course = take().toUpperCase();
        break;
      case "--from":
        // Resume after an interrupted run: the students below this index already hold
        // seats, and asking them again only returns replays.
        options.from = Number(take());
        break;
      case "--password":
        options.password = take();
        break;
      case "--email":
        // e.g. --email "student{i}@seatlock.test": {i} becomes the student index.
        options.emailTemplate = take();
        break;
      default:
        throw new Error(`unknown flag ${flag} (see the header of this file)`);
    }
  }
  return options;
}

/** One HTTP call. Never throws for a 4xx/5xx: the status is the answer we log. */
async function call(
  base: string,
  path: string,
  init?: { method?: string; body?: string; cookie?: string },
): Promise<Reply> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init?.cookie) headers.cookie = init.cookie;

  const res = await fetch(`${base}/${API_PREFIX}${path}`, {
    method: init?.method,
    body: init?.body,
    headers,
  });

  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body, cookie: cookiesFrom(res) };
}

/**
 * The session cookies arrive as separate Set-Cookie headers. `getSetCookie()` gives them
 * back one by one; the fallback keeps older runtimes working.
 */
function cookiesFrom(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const list =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : (res.headers.get("set-cookie") ?? "").split(/,(?=[^;=]+=)/);

  return list
    .map((entry) => entry.split(";")[0].trim())
    .filter((pair) => pair.includes("="))
    .join("; ");
}

function message(reply: Reply): string {
  const body = reply.body as { message?: unknown } | null;
  if (body && typeof body.message === "string") return body.message;
  if (body && Array.isArray(body.message)) return body.message.join("; ");
  return typeof reply.body === "string" ? reply.body.slice(0, 200) : "";
}

async function login(base: string, email: string, password: string) {
  const reply = await call(base, "/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  if (reply.status !== 200 && reply.status !== 201) {
    throw new Error(`login ${email} → ${reply.status} ${message(reply)}`);
  }
  if (!reply.cookie.includes("access_token=")) {
    throw new Error(
      `login ${email} → 200 but no access_token cookie. Something between this script ` +
        `and the API dropped Set-Cookie; point --base at the API itself.`,
    );
  }
  return reply.cookie;
}

async function sectionById(base: string, id: string): Promise<Section | null> {
  const reply = await call(base, `/sections/${id}`);
  return reply.status === 200 ? (reply.body as Section) : null;
}

/**
 * Claim seats until the section holds `targetBooked`, one distinct student per seat.
 * Returns the count the API reports, never a count of successful responses.
 */
async function fill(
  options: Options,
  section: Section,
  targetBooked: number,
  nextStudent: () => number,
): Promise<{ booked: number; refused: boolean; stalled: boolean }> {
  let booked = section.seatsBooked;
  let stalls = 0;
  let refused = false;

  while (booked < targetBooked && stalls < STALL_LIMIT) {
    const index = nextStudent();
    const email = options.emailTemplate.replace("{i}", String(index));
    const cookie = await login(options.base, email, options.password);
    const reply = await call(options.base, "/registrations", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        sectionId: section.id,
        // Stable per (student, section): a retry is a replay, never a second seat.
        idempotencyKey: `demo-prep:${section.id}:s${index}`,
      }),
    });

    // Full is the script working correctly, not failing: the seat went while this
    // student was logging in, and the server refused instead of overselling.
    if (reply.status === 409 && /full/i.test(message(reply))) {
      refused = true;
      break;
    }

    if (reply.status !== 200 && reply.status !== 201 && reply.status !== 409) {
      throw new Error(
        `claim ${section.course.code} as ${email} → ${reply.status} ${message(reply)}`,
      );
    }

    const now = await sectionById(options.base, section.id);
    const after = now ? now.seatsBooked : booked;
    stalls = after > booked ? 0 : stalls + 1;
    booked = Math.max(booked, after);
  }

  return { booked, refused, stalled: stalls >= STALL_LIMIT };
}

async function run(options: Options) {
  const health = await call(options.base, "/health");
  const info = health.body as {
    status?: string;
    mongo?: string;
    redis?: string;
    strategy?: string;
    gate?: { mode?: string; state?: string } | string;
  } | null;

  // eslint-disable-next-line no-console
  console.log(`\nAPI  ${options.base}/${API_PREFIX}  → ${health.status}`);
  if (health.status !== 200) {
    throw new Error(
      `health check failed (${health.status}). A sleeping free-tier instance may still ` +
        `be waking up; wait a minute and run it again.`,
    );
  }
  // eslint-disable-next-line no-console
  console.log(
    `     strategy=${info?.strategy} gate=${JSON.stringify(info?.gate)} ` +
      `mongo=${info?.mongo} redis=${info?.redis}`,
  );
  if (info?.strategy !== "v2") {
    // eslint-disable-next-line no-console
    console.log(
      `     note: claims will run under ${info?.strategy}, not the v2 gate the ` +
        `deployment is meant to use`,
    );
  }

  const listReply = await call(options.base, "/sections");
  if (listReply.status !== 200) {
    throw new Error(`GET /sections → ${listReply.status} ${message(listReply)}`);
  }
  const sections = listReply.body as Section[];

  const candidates = sections
    .filter((s) => !options.course || s.course.code === options.course)
    // capacity 1 is the seed's exactly-one-winner cannon: leave it alone.
    .filter((s) => s.capacity >= 3)
    // Smallest sections first: filling a 20-seat section to red is 20 claims, not 120.
    .sort((a, b) => a.capacity - b.capacity || a.available - b.available);

  const usedCourses = new Set<string>();
  const used = new Set<string>();
  const pick = (count: number, minHeadroom: number): Section[] => {
    const chosen: Section[] = [];
    for (const section of candidates) {
      if (chosen.length >= count) break;
      if (used.has(section.id)) continue;
      // One section per course, so the catalogue shows different bands rather than the
      // same course twice. A --course run wants the opposite: several sections of it.
      if (!options.course && usedCourses.has(section.course.code)) continue;
      if (section.available < minHeadroom) continue;
      used.add(section.id);
      usedCourses.add(section.course.code);
      chosen.push(section);
    }
    return chosen;
  };

  const fullTargets = pick(options.full, 2);
  const lowTargets = pick(options.low, options.lowSeats + 2);

  if (fullTargets.length === 0 && lowTargets.length === 0) {
    throw new Error(
      `no sections with room for this plan${options.course ? ` in ${options.course}` : ""}`,
    );
  }

  // One cursor over the seeded load users: every claim gets a fresh student, so no
  // account holds two sections and every claim takes the first-claim path.
  let cursor = options.from;
  const nextStudent = () => {
    const index = cursor;
    cursor += 1;
    return index;
  };

  const results: Array<{ section: Section; target: number }> = [];

  for (const section of fullTargets) {
    const target = section.capacity;
    // eslint-disable-next-line no-console
    console.log(
      `\nfill  ${section.course.code} ${label(section)}  ` +
        `${section.seatsBooked}/${section.capacity} → ${target}  (full)`,
    );
    const outcome = await fill(options, section, target, nextStudent);
    results.push({ section, target });
    // eslint-disable-next-line no-console
    console.log(
      `      ${outcome.booked}/${target}` +
        (outcome.refused ? "  refused by the server: full" : "") +
        (outcome.stalled ? "  stalled: no seat added by the last three claims" : ""),
    );
    await sleep(120); // let the counter settle before the next section's read
  }

  for (const section of lowTargets) {
    const target = section.capacity - options.lowSeats;
    // eslint-disable-next-line no-console
    console.log(
      `\nfill  ${section.course.code} ${label(section)}  ` +
        `${section.seatsBooked}/${section.capacity} → ${target}  (${options.lowSeats} left)`,
    );
    const outcome = await fill(options, section, target, nextStudent);
    results.push({ section, target });
    // eslint-disable-next-line no-console
    console.log(
      `      ${outcome.booked}/${target}` +
        (outcome.stalled ? "  stalled: no seat added by the last three claims" : ""),
    );
    await sleep(120);
  }

  // A final read, so the summary is what a browser would see — including anything the
  // reconciler or another session changed while this ran.
  const after = await call(options.base, "/sections");
  const current = new Map(
    ((after.body as Section[]) ?? []).map((s) => [s.id, s] as const),
  );

  // eslint-disable-next-line no-console
  console.log(`\nfinal state`);
  for (const { section } of results) {
    const now = current.get(section.id) ?? section;
    const state = now.available === 0 ? "FULL" : now.available <= 3 ? "few" : "open";
    // eslint-disable-next-line no-console
    console.log(
      `  ${state.padEnd(5)} ${now.course.code} ${label(now).padEnd(26)} ` +
        `${now.seatsBooked}/${now.capacity} booked, ${now.available} available`,
    );
  }

  // eslint-disable-next-line no-console
  console.log(`\ndemo notes`);
  for (const { section } of results) {
    const now = current.get(section.id) ?? section;
    // eslint-disable-next-line no-console
    console.log(
      `  ${now.course.code} ${label(now)}  →  /sections/${now.id}  (${now.available} free)`,
    );
  }
  // eslint-disable-next-line no-console
  console.log(
    `\n${results.length} section(s) prepared. Every seat is a real registration, so the ` +
      `reconciler has nothing to undo. Resume an interrupted run with --from ${cursor}.\n`,
  );
}

function label(section: Section): string {
  const days = section.schedule?.days?.join("/") ?? "";
  const time = section.schedule?.start
    ? `${section.schedule.start}-${section.schedule.end ?? ""}`
    : "";
  return `${days} ${time}`.trim();
}

const options = parseArgs(process.argv.slice(2));
run(options).catch((err: Error) => {
  // eslint-disable-next-line no-console
  console.error(`\ndemo-prep failed: ${err.message}\n`);
  process.exitCode = 1;
});
